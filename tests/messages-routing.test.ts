import type { CapturedChatCall, CapturedResponsesCall } from './helpers'
import type { AnthropicResponse } from '~/translator'
import type { ResponseStreamEvent } from '~/types'

import { describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { LocalModelCooldownError } from '~/clients/upstream-queue'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import {
  buildModel,
  buildResponsesResult,
  mockChatCompletions,
  mockResponses,
} from './helpers'
import {
  buildChatReply,
  buildCompletedResponse,
  buildModelWithEndpoints,
  cacheModels,
  createApp,
  postJson,
  useRouteTestHarness,
} from './helpers/route-harness'

useRouteTestHarness()

function postMessages(body: Record<string, unknown>, path = '/v1/messages') {
  return postJson(createApp(), path, {
    max_tokens: 256,
    messages: [{ role: 'user', content: 'hello' }],
    ...body,
  })
}

describe('messages routing', () => {
  test('/v1/messages keeps Anthropic error shape for a rejected local-cooldown fallback', async () => {
    cacheModels(
      buildModelWithEndpoints('source', ['/v1/messages']),
      buildModelWithEndpoints('target', ['/v1/messages']),
    )
    getCachedConfig().overloadFallbacks = { source: 'target' }

    let calls = 0
    CopilotClient.prototype.createMessages = (async () => {
      calls++
      if (calls === 1) {
        throw new LocalModelCooldownError({ requestId: 'messages-local-cooldown', retryCount: 0, sourceModel: 'source' }, '3')
      }
      throw new HTTPError(400, { error: { message: 'target preflight failed', type: 'invalid_request_error' } })
    }) as typeof CopilotClient.prototype.createMessages

    const response = await postMessages({ model: 'source', max_tokens: 32 })

    expect(response.status).toBe(529)
    expect(response.headers.get('retry-after')).toBe('3')
    expect(await response.json()).toEqual({
      type: 'error',
      error: { message: 'The selected upstream model is temporarily overloaded.', type: 'overloaded_error' },
    })
    expect(calls).toBe(2)
  })

  test('/v1/messages uses responses translation path for responses-only models', async () => {
    const calls: Array<CapturedResponsesCall> = []
    cacheModels(buildModelWithEndpoints('gpt-5', ['/responses']))
    CopilotClient.prototype.createResponses = mockResponses(
      buildCompletedResponse('gpt-5', 'translated', { usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }),
      calls,
    )

    const response = await postMessages({ model: 'gpt-5' })
    const json = await response.json() as AnthropicResponse

    expect(response.status).toBe(200)
    expect(json.content[0]).toMatchObject({ type: 'text', text: 'translated' })
    expect(calls[0]?.payload.model).toBe('gpt-5')
    expect(calls[0]?.payload.context_management).toBeUndefined()
  })

  test.each([
    {
      name: 'rejects server tools before Responses translation',
      model: buildModelWithEndpoints('gpt-5', ['/responses']),
      patch: 'createResponses' as const,
      extra: {
        messages: [{ role: 'user', content: 'Search the web.' }],
        tools: [{ type: 'web_search_future', name: 'web_search', input_schema: { type: 'object', properties: {} }, max_uses: 3 }],
      },
      code: 'unsupported_server_tool',
      messagePart: 'web_search_future',
    },
    {
      name: 'rejects server tools before Chat Completions translation',
      model: buildModel('chat-only'),
      patch: 'createChatCompletions' as const,
      extra: {
        messages: [{ role: 'user', content: 'Search the web.' }],
        tools: [{ type: 'web_search_future', name: 'web_search', max_uses: 3 }],
      },
      code: 'unsupported_server_tool',
      messagePart: 'web_search_future',
    },
    {
      name: 'rejects service_tier before Chat Completions translation',
      model: buildModel('chat-only'),
      patch: 'createChatCompletions' as const,
      extra: { service_tier: 'auto' },
      code: 'unsupported_service_tier',
      messagePart: undefined,
    },
  ])('/v1/messages $name', async ({ model, patch, extra, code, messagePart }) => {
    cacheModels(model)
    let upstreamCalls = 0
    CopilotClient.prototype[patch] = (async () => {
      upstreamCalls++
      throw new Error(`upstream ${patch} must not be called`)
    }) as never

    const response = await postMessages({ model: model.id, ...extra })
    const json = await response.json() as { type?: string, error?: { type?: string, code?: string, message?: string } }

    expect(response.status).toBe(400)
    expect(json.type).toBe('error')
    expect(json.error?.type).toBe('translation_error')
    expect(json.error?.code).toBe(code)
    if (messagePart)
      expect(json.error?.message).toContain(messagePart)
    expect(upstreamCalls).toBe(0)
  })

  test('/v1/messages translates a typed custom client tool through Responses', async () => {
    const calls: Array<CapturedResponsesCall> = []
    cacheModels(buildModelWithEndpoints('gpt-5', ['/responses']))
    CopilotClient.prototype.createResponses = mockResponses(
      buildResponsesResult({ id: 'resp_custom_tool', model: 'gpt-5', status: 'completed', output: [] }),
      calls,
    )

    const inputSchema = { type: 'object', properties: { value: { type: 'string' } } }
    const response = await postMessages({
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'Run the custom tool.' }],
      tools: [{ type: 'custom', name: 'custom_tool', input_schema: inputSchema }],
    })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.tools).toEqual([{ type: 'function', name: 'custom_tool', parameters: inputSchema }])
  })

  test('/v1/messages translates a typed custom client tool through Chat Completions', async () => {
    const calls: Array<CapturedChatCall> = []
    cacheModels(buildModel('chat-only'))
    CopilotClient.prototype.createChatCompletions = mockChatCompletions(buildChatReply('chat-only', 'ok', { id: 'chat_custom_tool' }), calls)

    const inputSchema = { type: 'object', properties: { value: { type: 'string' } } }
    const response = await postMessages({
      model: 'chat-only',
      messages: [{ role: 'user', content: 'Run the custom tool.' }],
      tools: [{ type: 'custom', name: 'custom_tool', input_schema: inputSchema }],
    })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.tools?.[0]).toMatchObject({
      type: 'function',
      function: { name: 'custom_tool', parameters: inputSchema },
    })
  })

  // Regression: the Anthropic -> Responses translator emits `phase` on assistant
  // messages, an output-only annotation that some models reject as input.
  test('/v1/messages responses path strips phase from translated input items', async () => {
    const calls: Array<CapturedResponsesCall> = []
    cacheModels(buildModelWithEndpoints('gpt-5', ['/responses']))
    CopilotClient.prototype.createResponses = mockResponses(
      buildResponsesResult({ id: 'resp_phase', status: 'completed', output: [], output_text: '' }),
      calls,
    )

    const response = await postMessages({
      model: 'gpt-5',
      messages: [
        { role: 'user', content: 'run the tool' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'calling it now' },
            { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { cmd: 'ls' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      ],
    })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    const input = calls[0]!.payload.input as Array<Record<string, unknown>>
    expect(input.length).toBeGreaterThan(0)
    for (const item of input)
      expect(item).not.toHaveProperty('phase')
  })

  test('/v1/messages accepts system messages before model rewrite', async () => {
    const calls: Array<CapturedResponsesCall> = []
    getCachedConfig().modelRewrites = [{ from: 'claude-opus-4-8', to: 'gpt-5' }]
    cacheModels(buildModelWithEndpoints('gpt-5', ['/responses']))
    CopilotClient.prototype.createResponses = mockResponses(buildCompletedResponse('gpt-5', 'translated'), calls)

    const response = await postMessages({
      model: 'claude-opus-4-8',
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'system', content: [{ type: 'text', text: 'Prefer concise replies.' }] },
        { role: 'user', content: 'continue' },
      ],
    }, '/v1/messages?beta=true')

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.model).toBe('gpt-5')
    expect(calls[0]?.payload.input).toEqual([
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Prefer concise replies.' }] },
      { type: 'message', role: 'user', content: 'continue' },
    ])
  })

  test('/v1/messages responses streaming path emits anthropic error event on malformed upstream chunk', async () => {
    cacheModels(buildModelWithEndpoints('gpt-5', ['/responses']))
    CopilotClient.prototype.createResponses = mockResponses((async function* () {
      yield {
        event: 'response.created',
        data: JSON.stringify({
          type: 'response.created',
          sequence_number: 1,
          response: buildResponsesResult({ model: 'gpt-5' }),
        } satisfies ResponseStreamEvent),
      }
      yield { event: 'response.output_text.delta', data: '{not-json}' }
    })(), [])

    const response = await postMessages({ model: 'gpt-5', stream: true })
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain('event: error')
    expect(body).toContain('"type":"error"')
  })
})
