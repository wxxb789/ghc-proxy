import type { CapturedChatCall, CapturedResponsesCall } from './helpers'
import type { AnthropicResponse } from '~/translator'

import { describe, expect, test } from 'bun:test'
import consola from 'consola'

import { CopilotClient } from '~/clients'
import { TerminalUpstreamRecoveryError } from '~/clients/upstream-queue'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import {
  buildModel,
  buildResponsesResult,
  buildVisionModel,
  createApp,
  mockChatCompletions,
  mockResponses,
} from './helpers'
import {
  buildChatReply,
  buildCompletedResponse,
  buildModelWithEndpoints,
  cacheModels,
  postJson,
  useRouteTestHarness,
} from './helpers/route-harness'

type CreateMessages = typeof CopilotClient.prototype.createMessages

useRouteTestHarness()

const COMPACT_SYSTEM = 'You are a helpful AI assistant tasked with summarizing conversations for context.'
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Zs6QAAAAASUVORK5CYII='

function postMessages(body: Record<string, unknown>) {
  return postJson(createApp(), '/v1/messages', {
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'hello' }],
    ...body,
  })
}

function imageUserMessage(text: string) {
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG } },
    ],
  }
}

function mockOverloadThenChat(calls: Array<CapturedChatCall>, sourceModel: string, requestId: string, headers?: Record<string, string>) {
  CopilotClient.prototype.createChatCompletions = (async (payload, options) => {
    calls.push({ payload, options })
    if (calls.length === 1) {
      throw new TerminalUpstreamRecoveryError(
        new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }, headers ? { headers } : undefined),
        { requestId, retryCount: 1, sourceModel },
      )
    }
    return buildChatReply(sourceModel, 'ok', { id: `chat_${requestId}` })
  }) as typeof CopilotClient.prototype.createChatCompletions
}

describe('messages compact routing and overload fallback', () => {
  test.each([
    {
      name: 'compact routing can move /v1/messages to configured small model',
      models: [buildModel('claude-opus-4.6'), buildModel('gpt-4.1-mini')],
      rewrites: undefined,
      messages: [{ role: 'user', content: 'Summarize the conversation so far.' }],
      expectedModel: 'gpt-4.1-mini',
    },
    {
      name: 'small-model routing preserves vision capability requirements',
      models: [buildVisionModel('claude-opus-4.6'), buildModel('gpt-4.1-mini')],
      rewrites: undefined,
      messages: [imageUserMessage('summarize this image')],
      expectedModel: 'claude-opus-4.6',
    },
    {
      name: 'compact routing evaluates the REWRITTEN model, not the requested one',
      models: [buildModel('claude-opus-5'), buildModel('gpt-4.1-mini')],
      rewrites: [{ from: 'claude-opus-4.6', to: 'claude-opus-5' }],
      messages: [{ role: 'user', content: 'Summarize the conversation so far.' }],
      expectedModel: 'gpt-4.1-mini',
    },
    {
      name: 'compact routing declines when the rewritten model out-classes the small model',
      models: [buildVisionModel('claude-opus-5'), buildModel('gpt-4.1-mini')],
      rewrites: [{ from: 'claude-opus-4.6', to: 'claude-opus-5' }],
      messages: [imageUserMessage('summarize this image')],
      expectedModel: 'claude-opus-5',
    },
  ])('$name', async ({ models, rewrites, messages, expectedModel }) => {
    const chatCalls: Array<CapturedChatCall> = []
    cacheModels(...models)
    const config = getCachedConfig()
    config.smallModel = 'gpt-4.1-mini'
    config.compactUseSmallModel = true
    if (rewrites)
      config.modelRewrites = rewrites.map(r => ({ ...r }))
    CopilotClient.prototype.createChatCompletions = mockChatCompletions(buildChatReply(expectedModel), chatCalls)

    const response = await postMessages({ model: 'claude-opus-4.6', system: COMPACT_SYSTEM, messages })

    expect(response.status).toBe(200)
    expect(chatCalls[0]?.payload.model).toBe(expectedModel)
  })

  test('compact fallback applies one exact target after source resolution', async () => {
    const calls: Array<CapturedChatCall> = []
    cacheModels(buildModel('claude-opus-4.6'), buildModel('gpt-4.1-mini'), buildModel('gpt-5-target'), buildModel('wrong-target'))
    Object.assign(getCachedConfig(), {
      smallModel: 'gpt-4.1-mini',
      compactUseSmallModel: true,
      overloadFallbacks: { 'gpt-4.1-mini': 'gpt-5-target' },
      modelRewrites: [{ from: 'gpt-5-target', to: 'wrong-target' }],
    })
    mockOverloadThenChat(calls, 'gpt-4.1-mini', 'messages-fallback', { 'retry-after': '3' })

    const response = await postMessages({
      model: 'claude-opus-4.6',
      system: COMPACT_SYSTEM,
      messages: [{ role: 'user', content: 'Summarize the conversation so far.' }],
    })
    const body = await response.json() as AnthropicResponse

    expect(response.status).toBe(200)
    expect(calls.map(c => c.payload.model)).toEqual(['gpt-4.1-mini', 'gpt-5-target'])
    expect(body.model).toBe('gpt-5-target')
  })

  test('late CAPI source resolution retains the pristine payload for fallback', async () => {
    const calls: Array<CapturedChatCall> = []
    cacheModels(buildModel('late-source'), buildModel('target'))
    Object.assign(getCachedConfig(), {
      modelFallback: { claudeOpus: 'late-source' },
      overloadFallbacks: { 'late-source': 'target' },
    })
    mockOverloadThenChat(calls, 'late-source', 'late-capi-fallback')

    const response = await postMessages({ model: 'claude-opus-unadvertised', max_tokens: 256 })
    const body = await response.json() as AnthropicResponse

    expect(response.status).toBe(200)
    expect(calls.map(c => c.payload.model)).toEqual(['late-source', 'target'])
    expect(body.model).toBe('target')
  })

  test('structured output fallback uses a Responses target without a structured_outputs flag', async () => {
    const responsesCalls: Array<CapturedResponsesCall> = []
    cacheModels(
      buildModelWithEndpoints('claude-opus-5', ['/v1/messages'], (m) => {
        m.capabilities.supports.structured_outputs = true
      }),
      buildModelWithEndpoints('responses-target', ['/responses']),
    )
    getCachedConfig().overloadFallbacks = { 'claude-opus-5': 'responses-target' }

    let sourceCalls = 0
    CopilotClient.prototype.createMessages = (async () => {
      sourceCalls++
      throw new TerminalUpstreamRecoveryError(
        new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }),
        { requestId: 'structured-output-fallback', retryCount: 1, sourceModel: 'claude-opus-5' },
      )
    }) as CreateMessages
    CopilotClient.prototype.createResponses = mockResponses(
      buildCompletedResponse('responses-target', '{"answer":"ok"}', { id: 'resp_fallback' }),
      responsesCalls,
    )

    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
    const response = await postMessages({
      model: 'claude-opus-5',
      max_tokens: 256,
      output_config: { format: { type: 'json_schema', schema } },
    })

    expect(response.status).toBe(200)
    expect(sourceCalls).toBe(1)
    expect(responsesCalls).toHaveLength(1)
    expect(responsesCalls[0]?.payload.model).toBe('responses-target')
    expect(responsesCalls[0]?.payload.text?.format).toMatchObject({ type: 'json_schema', schema })
  })

  test('structured output fallback rejects a native-only target that cannot keep strict or description', async () => {
    cacheModels(
      buildModelWithEndpoints('messages-source', ['/v1/messages', '/responses'], (m) => {
        m.capabilities.supports.structured_outputs = true
      }),
      buildModelWithEndpoints('messages-target', ['/v1/messages'], (m) => {
        m.capabilities.supports.structured_outputs = true
      }),
    )
    getCachedConfig().overloadFallbacks = { 'messages-source': 'messages-target' }

    const originalWarn = consola.warn
    const fallbackEvents: string[] = []
    consola.warn = ((message: unknown) => {
      if (typeof message === 'string' && message.startsWith('Upstream '))
        fallbackEvents.push(message)
    }) as unknown as typeof consola.warn

    const sourceError = new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } })
    const models: string[] = []
    CopilotClient.prototype.createResponses = (async (payload) => {
      models.push(payload.model)
      throw new TerminalUpstreamRecoveryError(sourceError, {
        requestId: 'structured-output-native-only-fallback',
        retryCount: 1,
        sourceModel: 'messages-source',
      })
    }) as typeof CopilotClient.prototype.createResponses
    CopilotClient.prototype.createMessages = (async (payload) => {
      models.push(payload.model)
      throw new Error('unexpected native Messages call')
    }) as CreateMessages
    CopilotClient.prototype.createChatCompletions = (async (payload) => {
      models.push(payload.model)
      throw new Error('unexpected Chat Completions call')
    }) as typeof CopilotClient.prototype.createChatCompletions

    try {
      for (const annotation of [{ strict: true }, { description: 'An answer.' }]) {
        models.length = 0
        fallbackEvents.length = 0
        const response = await postMessages({
          model: 'messages-source',
          max_tokens: 256,
          output_config: { format: { type: 'json_schema', schema: { type: 'object', properties: {} }, ...annotation } },
        })

        expect(response.status).toBe(529)
        expect(await response.json()).toEqual({ type: 'error', ...sourceError.body })
        expect(models).toEqual(['messages-source'])
        expect(fallbackEvents).toHaveLength(1)
        expect(fallbackEvents[0]).toContain(' unsupported-structured-output ')
        expect(fallbackEvents[0]).toContain('model=messages-source')
      }
    }
    finally {
      consola.warn = originalWarn
    }
  })

  test('/v1/messages preserves source 529 when target lacks parallel tool calls', async () => {
    cacheModels(
      buildModelWithEndpoints('messages-source', ['/v1/messages']),
      buildModelWithEndpoints('responses-target', ['/responses'], (m) => {
        m.capabilities.supports.parallel_tool_calls = false
      }),
    )
    getCachedConfig().overloadFallbacks = { 'messages-source': 'responses-target' }

    const sourceError = new HTTPError(
      529,
      { error: { message: 'source overloaded', type: 'overloaded_error' } },
      { headers: { 'retry-after': '7' } },
    )
    let sourceCalls = 0
    let targetCalls = 0
    CopilotClient.prototype.createMessages = (async () => {
      sourceCalls++
      throw new TerminalUpstreamRecoveryError(sourceError, {
        requestId: 'parallel-tools-fallback',
        retryCount: 1,
        sourceModel: 'messages-source',
      })
    }) as CreateMessages
    CopilotClient.prototype.createResponses = (async () => {
      targetCalls++
      return buildResponsesResult({ model: 'responses-target', status: 'completed' })
    }) as typeof CopilotClient.prototype.createResponses

    const response = await postMessages({
      model: 'messages-source',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'look this up' }],
      tools: [{ name: 'lookup', description: 'Look up a value', input_schema: { type: 'object', properties: {} } }],
    })

    expect(response.status).toBe(529)
    expect(response.headers.get('retry-after')).toBe('7')
    expect(await response.json()).toEqual({ type: 'error', ...sourceError.body })
    expect(sourceCalls).toBe(1)
    expect(targetCalls).toBe(0)
  })
})
