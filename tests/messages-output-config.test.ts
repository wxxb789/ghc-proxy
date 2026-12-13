import type { CapturedMessagesCall, CapturedResponsesCall } from './helpers'

import { describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { modelCache } from '~/state'
import { normalizeOutputConfigEffort } from '~/transform'
import { buildModel, mockMessages, mockResponses } from './helpers'
import {
  buildAnthropicReply,
  buildCompletedResponse,
  buildModelWithEndpoints,
  cacheModels,
  createApp,
  postJson,
  useRouteTestHarness,
} from './helpers/route-harness'

type CreateMessages = typeof CopilotClient.prototype.createMessages

useRouteTestHarness()

const answerSchema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
}

function postMessages(body: Record<string, unknown>, path = '/v1/messages') {
  return postJson(createApp(), path, {
    max_tokens: 256,
    messages: [{ role: 'user', content: 'hello' }],
    ...body,
  })
}

describe('messages output_config and cache_control', () => {
  test.each([
    {
      name: 'routes structured output_config format through Responses when available',
      modelId: 'claude-opus-4.7',
      structuredOutputs: false,
      outputConfig: {
        effort: 'max',
        format: {
          type: 'json_schema',
          schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false },
        },
      },
      expectedEffort: 'max',
    },
    {
      name: 'routes a deny-list model format through Responses when available',
      modelId: 'claude-sonnet-4.5',
      structuredOutputs: true,
      outputConfig: {
        format: {
          type: 'json_schema',
          schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
        },
      },
      expectedEffort: undefined,
    },
  ])('/v1/messages $name', async ({ modelId, structuredOutputs, outputConfig, expectedEffort }) => {
    const calls: Array<CapturedResponsesCall> = []
    cacheModels(buildModelWithEndpoints(modelId, ['/v1/messages', '/responses'], (m) => {
      if (structuredOutputs)
        m.capabilities.supports.structured_outputs = true
    }))
    CopilotClient.prototype.createMessages = (() => {
      throw new Error('native messages should not receive this structured output_config.format')
    }) as CreateMessages
    CopilotClient.prototype.createResponses = mockResponses(buildCompletedResponse(modelId, '{"title":"native"}'), calls)

    const response = await postMessages({ model: modelId, output_config: outputConfig })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.text).toEqual({
      format: { type: 'json_schema', name: 'anthropic_output', schema: outputConfig.format.schema },
    })
    expect(calls[0]?.payload.reasoning?.effort).toBe(expectedEffort)
  })

  test.each([
    {
      name: 'rejects structured output_config format when Responses is unavailable',
      model: buildModelWithEndpoints('claude-opus-4.7', ['/v1/messages']),
      outputConfig: { effort: 'max', format: { type: 'json_schema', schema: { type: 'object' } } },
    },
    {
      name: 'rejects a format instead of silently stripping it on output_config deny-list models',
      model: buildModelWithEndpoints('claude-sonnet-4.5', ['/v1/messages', '/chat/completions'], (m) => {
        m.capabilities.supports.structured_outputs = true
      }),
      outputConfig: { format: { type: 'json_schema', schema: { type: 'object' } } },
    },
  ])('/v1/messages $name', async ({ model, outputConfig }) => {
    cacheModels(model)
    CopilotClient.prototype.createMessages = (() => {
      throw new Error('unsupported structured output should fail before upstream native messages')
    }) as CreateMessages

    const response = await postMessages({ model: model.id, output_config: outputConfig })
    const json = await response.json() as { error?: { code?: string, param?: string } }

    expect(response.status).toBe(400)
    expect(json.error?.code).toBe('unsupported_output_config_format')
    expect(json.error?.param).toBe('output_config.format')
  })

  test.each([
    { name: 'drops nullable output_config effort before upstream', modelId: 'claude-opus-4.6', advertised: undefined, efforts: [null], expected: [undefined] },
    { name: 'clamps unsupported high-end output_config effort', modelId: 'claude-opus-4.6', advertised: ['low', 'medium', 'high'], efforts: ['xhigh', 'max'], expected: [{ effort: 'high' }, { effort: 'high' }] },
    { name: 'uses highest advertised output_config effort', modelId: 'claude-opus-4.7', advertised: ['medium'], efforts: ['xhigh'], expected: [{ effort: 'medium' }] },
    { name: 'preserves output_config effort without model metadata', modelId: 'claude-sonnet-4.6', advertised: undefined, efforts: ['xhigh'], expected: [{ effort: 'xhigh' }] },
    { name: 'strips output_config for models in deny-list', modelId: 'claude-sonnet-4.5', advertised: undefined, efforts: ['high'], expected: [undefined] },
  ])('/v1/messages native path $name', async ({ modelId, advertised, efforts, expected }) => {
    const calls: Array<CapturedMessagesCall> = []
    cacheModels(buildModelWithEndpoints(modelId, ['/v1/messages'], (m) => {
      if (advertised)
        m.capabilities.supports.reasoning_effort = [...advertised]
    }))
    CopilotClient.prototype.createMessages = mockMessages(buildAnthropicReply(modelId, 'native'), calls)

    for (const effort of efforts) {
      const response = await postMessages({ model: modelId, output_config: { effort } })
      expect(response.status).toBe(200)
    }

    expect(calls.map(c => c.payload.output_config)).toEqual([...expected])
  })

  test('/v1/messages native path strips cache_control.scope from system, messages, and tools', async () => {
    const calls: Array<CapturedMessagesCall> = []
    cacheModels(buildModelWithEndpoints('claude-sonnet-4.5', ['/v1/messages']))
    CopilotClient.prototype.createMessages = mockMessages(buildAnthropicReply('claude-sonnet-4.5'), calls)

    const response = await postMessages({
      model: 'claude-sonnet-4.5',
      system: [{ type: 'text', text: 'System prompt', cache_control: { type: 'ephemeral', scope: 'turn' } }],
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral', scope: 'session' } }],
        cache_control: { type: 'ephemeral', scope: 'turn' },
      }],
      tools: [{
        name: 'Bash',
        input_schema: { type: 'object', properties: { cmd: { type: 'string' } } },
        cache_control: { type: 'ephemeral', scope: 'turn' },
      }],
    })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    const payload = calls[0]!.payload as unknown as Record<string, Array<Record<string, unknown>>>
    expect(payload.system[0]!.cache_control).toEqual({ type: 'ephemeral' })
    expect(payload.messages[0]!.cache_control).toEqual({ type: 'ephemeral' })
    expect((payload.messages[0]!.content as Array<Record<string, unknown>>)[0]!.cache_control).toEqual({ type: 'ephemeral' })
    expect(payload.tools[0]!.cache_control).toEqual({ type: 'ephemeral' })
  })
})

describe('normalizeOutputConfigEffort', () => {
  function modelWithEfforts(efforts?: readonly string[]) {
    return buildModelWithEndpoints('claude-test', ['/v1/messages'], (m) => {
      if (efforts)
        m.capabilities.supports.reasoning_effort = [...efforts]
    })
  }

  test.each([
    { name: 'passes through a supported effort unchanged', input: 'xhigh', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], expected: 'xhigh' },
    { name: 'passes through max when supported', input: 'max', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], expected: 'max' },
    { name: 'clamps an unsupported effort to the highest advertised level', input: 'low', efforts: ['xhigh', 'max'], expected: 'max' },
    { name: 'treats max as higher than xhigh when clamping', input: 'medium', efforts: ['high', 'xhigh', 'max'], expected: 'max' },
    { name: 'clamps to xhigh when max is not advertised', input: 'max', efforts: ['low', 'medium', 'high', 'xhigh'], expected: 'xhigh' },
    { name: 'returns undefined when the model advertises no reasoning_effort', input: 'high', efforts: undefined, expected: undefined },
  ])('$name', ({ input, efforts, expected }) => {
    expect(normalizeOutputConfigEffort(input, modelWithEfforts(efforts))).toBe(expected)
  })

  test('returns undefined when model metadata is missing', () => {
    expect(normalizeOutputConfigEffort('high', undefined)).toBeUndefined()
  })
})

describe('/v1/messages serves structured output natively when the model supports it', () => {
  test.each([
    { name: 'forwards a bare format to native rather than rejecting it', outputConfig: { format: { type: 'json_schema', schema: answerSchema } } },
    { name: 'strips name, a pure label native rejects as an extra input', outputConfig: { format: { type: 'json_schema', schema: answerSchema, name: 'my_output' } } },
    { name: 'keeps output_config.format when no effort is set', outputConfig: { effort: null, format: { type: 'json_schema', schema: answerSchema } } },
  ])('$name', async ({ outputConfig }) => {
    const calls: Array<CapturedMessagesCall> = []
    cacheModels(buildModelWithEndpoints('claude-opus-5', ['/v1/messages'], (m) => {
      m.capabilities.supports.structured_outputs = true
    }))
    CopilotClient.prototype.createMessages = mockMessages(buildAnthropicReply('claude-opus-5', '{"answer":"ok"}'), calls)

    const response = await postMessages({ model: 'claude-opus-5', output_config: outputConfig }, '/v1/messages?beta=true')

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.output_config?.format).toEqual({ type: 'json_schema', schema: answerSchema })
    expect(calls[0]?.payload.output_config?.effort).toBeUndefined()
  })

  test.each([
    { name: 'leaves description requests off the native path rather than stripping them', modelId: 'claude-opus-5', structuredOutputs: true, format: { type: 'json_schema', schema: answerSchema, description: 'Answer in one word.' }, expectedCode: 'unsupported_output_config_format' },
    { name: 'leaves strict requests off the native path', modelId: 'claude-opus-5', structuredOutputs: true, format: { type: 'json_schema', schema: answerSchema, strict: true }, expectedCode: 'unsupported_output_config_format' },
    { name: 'does not use native for a model that does not advertise structured_outputs', modelId: 'claude-legacy', structuredOutputs: false, format: { type: 'json_schema', schema: answerSchema }, expectedCode: undefined },
  ])('$name', async ({ modelId, structuredOutputs, format, expectedCode }) => {
    cacheModels(buildModelWithEndpoints(modelId, ['/v1/messages'], (m) => {
      m.capabilities.supports.structured_outputs = structuredOutputs
    }))

    const response = await postMessages({ model: modelId, output_config: { format } }, '/v1/messages?beta=true')

    expect(response.status).toBe(400)
    if (expectedCode) {
      const json = await response.json() as { error?: { code?: string } }
      expect(json.error?.code).toBe(expectedCode)
    }
  })
})

describe('supportsStructuredOutputs excludes Vertex-blocked models', () => {
  test.each([
    { name: 'returns false for a model blocked by the Vertex org policy', id: 'claude-opus-4.7', advertised: true, expected: false },
    { name: 'returns true for a model that advertises it and is not blocked', id: 'claude-opus-5', advertised: true, expected: true },
    { name: 'returns false when the model does not advertise it', id: 'claude-legacy', advertised: false, expected: false },
  ])('$name', ({ id, advertised, expected }) => {
    const model = buildModel(id, { supported_endpoints: ['/v1/messages'] })
    model.capabilities.supports.structured_outputs = advertised
    expect(modelCache.supportsStructuredOutputs(model)).toBe(expected)
  })
})
