import type { CapturedMessagesCall } from './helpers'

import { describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { getCachedConfig } from '~/lib/config'
import { sanitizeNativeMessagesPayloadForCopilot } from '~/routes/messages/strategies/native-messages'
import { processAnthropicBetaHeader } from '~/transform/beta-headers'
import { mockMessages } from './helpers'
import {
  buildAnthropicReply,
  buildModelWithEndpoints,
  cacheModels,
  createApp,
  postJson,
  useRouteTestHarness,
} from './helpers/route-harness'

useRouteTestHarness()

function setupNative(modelId: string, mutate?: Parameters<typeof buildModelWithEndpoints>[2]) {
  const calls: Array<CapturedMessagesCall> = []
  cacheModels(buildModelWithEndpoints(modelId, ['/v1/messages'], mutate))
  CopilotClient.prototype.createMessages = mockMessages(buildAnthropicReply(modelId, 'native'), calls)
  const post = (body: Record<string, unknown> = {}) => postJson(createApp(), '/v1/messages', {
    model: modelId,
    max_tokens: 256,
    messages: [{ role: 'user', content: 'hello' }],
    ...body,
  })
  return { calls, post }
}

describe('messages native forwarding', () => {
  test('/v1/messages uses native messages path when model supports it', async () => {
    const { calls, post } = setupNative('claude-sonnet-4.5')
    const response = await post()
    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
  })

  test.each([
    { name: 'name-less server toolset', tool: { type: 'browser_toolset_20260801' }, prompt: 'Use the browser.' },
    { name: 'built-in web_search server tool', tool: { type: 'web_search_20250305', name: 'web_search', max_uses: 8 }, prompt: 'Search the web.' },
  ])('/v1/messages native path forwards $name unchanged', async ({ tool, prompt }) => {
    const { calls, post } = setupNative('claude-opus-5')
    const response = await post({ messages: [{ role: 'user', content: prompt }], tools: [tool] })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload.tools as unknown).toEqual([tool])
  })

  test('/v1/messages native path forwards a Claude Code advisor turn unchanged', async () => {
    const { calls, post } = setupNative('claude-sonnet-5.5')
    const advisorTool = { type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5.5', defer_loading: true }
    const systemMessage = {
      role: 'system',
      content: [
        { type: 'text', text: '# Advisor Tool\n\nYou have access to an `advisor` tool.' },
        { type: 'tool_addition', tool: { type: 'tool_reference', name: 'advisor' }, cache_control: { type: 'ephemeral' } },
      ],
      output_config: { effort: 'medium' },
    }
    const readTool = { name: 'Read', description: 'read a file', input_schema: { type: 'object' } }

    const response = await post({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, systemMessage],
      tools: [readTool, advisorTool],
    })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload.messages[1] as unknown).toEqual(systemMessage)
    expect(calls[0]?.payload.tools as unknown).toEqual([readTool, advisorTool])
  })

  test('/v1/messages native path forwards tool_reference blocks when acceptToolReference is enabled', async () => {
    getCachedConfig().acceptToolReference = true
    const { calls, post } = setupNative('claude-sonnet-5.5')
    const toolResult = { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'tool_reference', tool_name: 'Skill' }] }

    const response = await post({ messages: [{ role: 'user', content: [toolResult] }] })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.messages[0]?.content as unknown).toEqual([toolResult])
  })

  test('/v1/messages native path stringifies a mixed search_result + tool_reference result', async () => {
    getCachedConfig().acceptToolReference = true
    const { calls, post } = setupNative('claude-sonnet-5.5')

    const response = await post({
      messages: [{
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [
            { type: 'text', text: 'Found:' },
            { type: 'search_result', source: 'https://example.com', title: 'Example', content: [{ type: 'text', text: 'Body' }] },
            { type: 'tool_reference', tool_name: 'Skill' },
          ],
        }],
      }],
    })

    expect(response.status).toBe(200)
    const content = calls[0]?.payload.messages[0]?.content
    if (!Array.isArray(content) || content[0]?.type !== 'tool_result' || !Array.isArray(content[0].content) || content[0].content[0]?.type !== 'text')
      throw new TypeError('Expected flattened tool_result text block')
    expect(content[0].content[0].text).toContain('[search result]')
    expect(content[0].content[0].text).toContain('[tool reference: Skill]')
  })

  test.each([
    {
      name: 'does not inject thinking or output_config',
      modelId: 'claude-sonnet-4.5',
      adaptive: true,
      body: {},
      expectedThinking: undefined,
      expectedOutputConfig: undefined,
    },
    {
      name: 'preserves explicit thinking configuration',
      modelId: 'claude-sonnet-4.6',
      adaptive: true,
      body: { thinking: { type: 'disabled' }, output_config: { effort: 'max' } },
      expectedThinking: { type: 'disabled' },
      expectedOutputConfig: { effort: 'max' },
    },
    {
      name: 'converts enabled thinking to adaptive for adaptive-thinking models',
      modelId: 'claude-sonnet-5',
      adaptive: true,
      body: { max_tokens: 64, thinking: { type: 'enabled', budget_tokens: 30000 } },
      expectedThinking: { type: 'adaptive' },
      expectedOutputConfig: { effort: 'high' },
    },
    {
      name: 'keeps enabled thinking for models without adaptive thinking',
      modelId: 'claude-sonnet-4.6',
      adaptive: false,
      body: { max_tokens: 64, thinking: { type: 'enabled', budget_tokens: 12000 } },
      expectedThinking: { type: 'enabled', budget_tokens: 12000 },
      expectedOutputConfig: undefined,
    },
    {
      name: 'preserves explicit output_config.effort when converting enabled thinking',
      modelId: 'claude-sonnet-5',
      adaptive: true,
      body: { max_tokens: 64, thinking: { type: 'enabled', budget_tokens: 30000 }, output_config: { effort: 'low' } },
      expectedThinking: { type: 'adaptive' },
      expectedOutputConfig: { effort: 'low' },
    },
  ])('/v1/messages native path $name', async ({ modelId, adaptive, body, expectedThinking, expectedOutputConfig }) => {
    const { calls, post } = setupNative(modelId, (model) => {
      model.capabilities.supports.adaptive_thinking = adaptive
    })
    const response = await post(body)

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.thinking).toEqual(expectedThinking)
    expect(calls[0]?.payload.output_config).toEqual(expectedOutputConfig)
  })

  // Loosening the ingress schema only helps if unrecognized fields survive
  // sanitizeOutputConfig instead of being rebuilt away.
  test('/v1/messages native path forwards unrecognized output_config fields to upstream', async () => {
    const { calls, post } = setupNative('claude-opus-5')
    const response = await post({ max_tokens: 64, output_config: { effort: 'high', verbosity: 'low' } })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.output_config as Record<string, unknown>).toMatchObject({ effort: 'high', verbosity: 'low' })
  })
})

describe('native messages Copilot sanitization', () => {
  const searchResultBlock = {
    type: 'search_result' as const,
    source: 'https://example.com',
    title: 'Example',
    content: [{ type: 'text' as const, text: 'Alpha' }],
  }

  test('strips top-level citations before native upstream forwarding', () => {
    const payload = sanitizeNativeMessagesPayloadForCopilot({
      model: 'claude-opus-4.7',
      max_tokens: 32,
      citations: { enabled: true },
      messages: [{ role: 'user', content: 'hello' }],
    } as Parameters<typeof sanitizeNativeMessagesPayloadForCopilot>[0] & { citations: unknown })

    expect('citations' in payload).toBe(false)
  })

  test('keeps pure search_result tool outputs for native upstream forwarding', () => {
    const payload = sanitizeNativeMessagesPayloadForCopilot({
      model: 'claude-opus-4.7',
      max_tokens: 32,
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [searchResultBlock] }] }],
    })

    expect(payload.messages[0].content).toMatchObject([{ type: 'tool_result', content: [{ type: 'search_result' }] }])
  })

  test('flattens mixed search_result tool outputs for native upstream forwarding', () => {
    const payload = sanitizeNativeMessagesPayloadForCopilot({
      model: 'claude-opus-4.7',
      max_tokens: 32,
      messages: [{
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [{ type: 'text', text: 'Preface' }, searchResultBlock],
        }],
      }],
    })

    expect(payload.messages[0].content).toMatchObject([{
      type: 'tool_result',
      content: [{ type: 'text', text: 'Preface\n\n[search result]\nTitle: Example\nSource: https://example.com\nContent:\nAlpha' }],
    }])
  })
})

describe('processAnthropicBetaHeader', () => {
  test.each([
    { name: 'strips context-* beta', input: 'context-1m-2025-01-01', expected: undefined },
    { name: 'preserves non-context betas while stripping context-*', input: 'context-1m-2025-01-01,max-tokens-3-5-sonnet-2024-07-15', expected: 'max-tokens-3-5-sonnet-2024-07-15' },
    { name: 'strips mid-conversation system beta before forwarding to Copilot', input: 'mid-conversation-system-2026-04-07,max-tokens-3-5-sonnet-2024-07-15', expected: 'max-tokens-3-5-sonnet-2024-07-15' },
    { name: 'preserves advisor tool betas while stripping context betas', input: 'advisor-tool-2026-03-01,mid-conversation-system-2026-04-07', expected: 'advisor-tool-2026-03-01' },
    { name: 'returns undefined header when no betas provided', input: null, expected: undefined },
  ])('$name', ({ input, expected }) => {
    expect(processAnthropicBetaHeader(input)).toBe(expected)
  })
})

describe('native messages sampling params', () => {
  test.each([
    { name: 'drops top_p when temperature is also present', params: { temperature: 0.5, top_p: 0.9 }, present: { temperature: 0.5 }, absent: ['top_p'] },
    { name: 'keeps top_p when temperature is absent', params: { top_p: 0.9 }, present: { top_p: 0.9 }, absent: [] },
    { name: 'forwards top_k unchanged', params: { top_k: 40 }, present: { top_k: 40 }, absent: [] },
  ])('$name', async ({ params, present, absent }) => {
    const { calls, post } = setupNative('claude-sonnet-4.5')
    const response = await post({ max_tokens: 64, ...params })

    expect(response.status).toBe(200)
    const payload = calls[0]!.payload as unknown as Record<string, unknown>
    expect(payload).toMatchObject(present)
    for (const key of absent)
      expect(key in payload).toBe(false)
  })
})

describe('/v1/messages native path clamps max_tokens to the advertised ceiling', () => {
  test.each([
    { name: 'lowers an over-ceiling max_tokens to the advertised limit', ceiling: 64000, sent: 64001, expected: 64000 },
    { name: 'leaves a within-ceiling max_tokens untouched', ceiling: 64000, sent: 1024, expected: 1024 },
    { name: 'does not clamp when the model advertises no ceiling', ceiling: undefined, sent: 999999, expected: 999999 },
  ])('$name', async ({ ceiling, sent, expected }) => {
    const { calls, post } = setupNative('claude-opus-5', (model) => {
      if (ceiling === undefined)
        delete (model.capabilities.limits as { max_output_tokens?: number }).max_output_tokens
      else
        model.capabilities.limits.max_output_tokens = ceiling
    })
    const response = await post({ max_tokens: sent })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.max_tokens).toBe(expected)
  })
})
