import type { CapturedResponsesCall } from './helpers'

import { describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { TerminalUpstreamRecoveryError } from '~/clients/upstream-queue'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import { buildResponsesResult, mockResponses } from './helpers'
import {
  buildModelWithEndpoints,
  cacheModels,
  createApp,
  postJson,
  useRouteTestHarness,
} from './helpers/route-harness'

useRouteTestHarness()

function setupResponses(modelId = 'gpt-4.1', mutate?: Parameters<typeof buildModelWithEndpoints>[2]) {
  const calls: Array<CapturedResponsesCall> = []
  cacheModels(buildModelWithEndpoints(modelId, ['/responses'], mutate))
  CopilotClient.prototype.createResponses = mockResponses(
    buildResponsesResult({ id: 'resp_1', model: modelId, status: 'completed', output_text: 'ok', usage: null }),
    calls,
  )
  const post = (body: Record<string, unknown> = {}) => postJson(createApp(), '/v1/responses', {
    model: modelId,
    input: [{ type: 'message', role: 'user', content: 'hello' }],
    ...body,
  })
  return { calls, post }
}

describe('responses and routing', () => {
  test('/v1/responses uses one compatible overload target and discloses it', async () => {
    const calls: Array<CapturedResponsesCall> = []
    cacheModels(
      buildModelWithEndpoints('source', ['/responses']),
      buildModelWithEndpoints('target', ['/responses'], (m) => {
        m.capabilities.supports.structured_outputs = false
      }),
    )
    getCachedConfig().overloadFallbacks = { source: 'target' }
    CopilotClient.prototype.createResponses = (async (payload, options) => {
      calls.push({ payload, options })
      if (calls.length === 1) {
        throw new TerminalUpstreamRecoveryError(
          new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }),
          { requestId: 'responses-fallback', retryCount: 1, sourceModel: 'source' },
        )
      }
      return buildResponsesResult({ model: 'source', status: 'completed' })
    }) as typeof CopilotClient.prototype.createResponses

    const response = await postJson(createApp(), '/v1/responses', {
      model: 'source',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      text: { format: { type: 'text' } },
    })
    const body = await response.json() as { model: string }

    expect(response.status).toBe(200)
    expect(calls.map(c => c.payload.model)).toEqual(['source', 'target'])
    expect(body.model).toBe('target')
  })

  test('/v1/responses preserves source 529 when target lacks a requested capability', async () => {
    cacheModels(
      buildModelWithEndpoints('source', ['/responses']),
      buildModelWithEndpoints('target', ['/responses'], (m) => {
        m.capabilities.supports.tool_calls = false
      }),
    )
    getCachedConfig().overloadFallbacks = { source: 'target' }
    let calls = 0
    CopilotClient.prototype.createResponses = (async () => {
      calls++
      throw new TerminalUpstreamRecoveryError(
        new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }, { headers: { 'retry-after': '4' } }),
        { requestId: 'responses-rejected', retryCount: 1, sourceModel: 'source' },
      )
    }) as typeof CopilotClient.prototype.createResponses

    const response = await postJson(createApp(), '/v1/responses', {
      model: 'source',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
    })

    expect(response.status).toBe(529)
    expect(response.headers.get('retry-after')).toBe('4')
    expect(calls).toBe(1)
  })

  test('/v1/responses transforms apply_patch before forwarding', async () => {
    const { calls, post } = setupResponses()
    const response = await post({ tools: [{ type: 'custom', name: 'apply_patch' }] })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.tools).toHaveLength(1)
    expect(calls[0]?.payload.tools?.[0]).toMatchObject({ type: 'function', name: 'apply_patch', strict: false })
  })

  test.each([
    { name: 'omits strict when the caller sent none', extra: {} },
    { name: 'folds a caller-sent strict:null into omission', extra: { strict: null } },
  ])('/v1/responses $name', async ({ extra }) => {
    const { calls, post } = setupResponses()
    const response = await post({
      tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' }, ...extra }],
    })

    expect(response.status).toBe(200)
    const tool = calls[0]?.payload.tools?.[0]
    expect(tool).toMatchObject({ type: 'function', name: 'get_weather' })
    expect(tool && 'strict' in tool).toBe(false)
    expect(tool?.parameters).toEqual({ type: 'object' })
  })

  test.each([
    { sent: true, label: 'true' },
    { sent: false, label: 'false' },
  ])('/v1/responses forwards a caller-sent strict:$label', async ({ sent }) => {
    const { calls, post } = setupResponses()
    const response = await post({
      tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' }, strict: sent }],
    })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.tools?.[0]?.strict).toBe(sent)
  })

  test('/v1/responses forwards a function parameter schema unmodified', async () => {
    const { calls, post } = setupResponses()
    const parameters = {
      type: 'object',
      properties: { command: { type: 'string' }, timeout: { type: 'number' } },
      required: ['command'],
    }
    const response = await post({ tools: [{ type: 'function', name: 'Bash', parameters }] })

    expect(response.status).toBe(200)
    const tool = calls[0]?.payload.tools?.[0]
    expect(tool).toMatchObject({ type: 'function', name: 'Bash', parameters })
    expect(tool && 'strict' in tool).toBe(false)
    expect(tool?.parameters).not.toHaveProperty('additionalProperties')
  })

  test('/v1/responses strips unsupported JSON Schema format annotations from function tools', async () => {
    const { calls, post } = setupResponses()
    const response = await post({
      tools: [{
        type: 'function',
        name: 'WebFetch',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', format: 'uri' },
            timeout: { type: 'number', format: 'int32' },
          },
          required: ['url'],
        },
      }],
    })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.tools?.[0]?.parameters).toEqual({
      type: 'object',
      properties: { url: { type: 'string' }, timeout: { type: 'number' } },
      required: ['url'],
    })
    expect(JSON.stringify(calls[0]?.payload.tools?.[0])).not.toContain('"format"')
  })

  test('/v1/responses strips upstream-incompatible schema metadata from function tools', async () => {
    const { calls, post } = setupResponses()
    const response = await post({
      tools: [{
        type: 'function',
        name: 'WebFetch',
        parameters: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            url: {
              type: 'string',
              title: 'URL',
              description: 'Fetch target',
              example: 'https://example.com',
              examples: ['https://example.com'],
              default: 'https://example.com',
              deprecated: false,
              readOnly: false,
              writeOnly: false,
              contentEncoding: 'utf-8',
              contentMediaType: 'text/plain',
            },
          },
        },
      }],
    })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.tools?.[0]).toMatchObject({
      type: 'function',
      name: 'WebFetch',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'Fetch target' } } },
    })
    expect(calls[0]?.payload.tools?.[0]?.parameters).not.toHaveProperty('required')
    const serialized = JSON.stringify(calls[0]?.payload.tools?.[0])
    for (const stripped of ['$schema', 'title', 'example', 'examples', 'default', 'deprecated', 'readOnly', 'writeOnly', 'contentEncoding', 'contentMediaType'])
      expect(serialized).not.toContain(`"${stripped}"`)
  })

  test('/v1/responses leaves nested object tool schemas untouched', async () => {
    const { calls, post } = setupResponses()
    const parameters = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        options: { type: 'object', properties: { limit: { type: 'integer' } } },
      },
    }
    const response = await post({
      tools: [{ type: 'function', name: 'plugin--nowledge-mem--nowledge_mem_search', parameters }],
    })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.tools?.[0]?.parameters).toEqual(parameters)
  })

  test('/v1/responses forwards builtin web_search tools upstream', async () => {
    const { calls, post } = setupResponses()
    const tools = [{ type: 'web_search' }, { type: 'web_search_preview' }]
    const response = await post({ tools })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload.tools).toEqual(tools as typeof calls[0]['payload']['tools'])
  })

  test('/v1/responses forwards a web_search tool_choice upstream', async () => {
    const { calls, post } = setupResponses()
    const response = await post({ tools: [{ type: 'web_search' }], tool_choice: { type: 'web_search' } })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload.tool_choice).toEqual({ type: 'web_search' })
  })
})

describe('POST /v1/responses clamps reasoning.effort to the advertised set', () => {
  test.each([
    { name: 'lowers an unadvertised effort to the highest advertised level', modelId: 'gpt-5.5', efforts: ['none', 'low', 'medium', 'high', 'xhigh'], sent: 'max', expected: 'xhigh' },
    { name: 'leaves an advertised effort untouched', modelId: 'gpt-5.5', efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sent: 'max', expected: 'max' },
    { name: 'rewrites none to the lowest advertised level for grok-4.5', modelId: 'grok-4.5', efforts: ['low', 'medium', 'high'], sent: 'none', expected: 'low' },
    { name: 'passes none through for a model with the same metadata that accepts it', modelId: 'gpt-5.3-codex', efforts: ['low', 'medium', 'high', 'xhigh'], sent: 'none', expected: 'none' },
    { name: 'passes none through when the model advertises it', modelId: 'gpt-5.5', efforts: ['none', 'low', 'medium', 'high'], sent: 'none', expected: 'none' },
    { name: 'passes minimal through on grok-4.5, which accepts it unadvertised', modelId: 'grok-4.5', efforts: ['low', 'medium', 'high'], sent: 'minimal', expected: 'minimal' },
  ])('$name', async ({ modelId, efforts, sent, expected }) => {
    const { calls, post } = setupResponses(modelId, (m) => {
      m.capabilities.supports.reasoning_effort = [...efforts]
    })
    const response = await post({ reasoning: { effort: sent } })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.reasoning?.effort).toBe(expected)
  })
})
