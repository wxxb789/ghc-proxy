import type { CapturedChatCall, CapturedDecisionsCall, CapturedEmbeddingCall, CapturedResponsesCall } from './helpers'
import type { CapiChatCompletionChunk } from '~/core/capi'
import type { HTTPErrorBody } from '~/lib/error'
import type { ChatCompletionChunk, ChatCompletionResponse, DecisionsResponse, EmbeddingResponse, ResponsesResult } from '~/types'
import type { AnthropicResponse } from '~/types/anthropic'

import { describe, expect, test } from 'bun:test'

import { getCachedConfig } from '~/lib/config'
import { createServer } from '~/server'
import { authStore, modelCache } from '~/state'
import { VERSION } from '~/util/version'
import {
  buildModel,
  createApp,
  expectCacheCheckpoints,
  mockEmbeddings,
  mockNonStreamingResponse,
  mockResponses,
  mockStreamingResponse,
  mockSystemOne,
  parseSse,
} from './helpers'
import {
  buildChatReply,
  buildCompletedResponse,
  buildModelWithEndpoints,
  cacheModels,
  getJson,
  postJson,
  stubCurrentTarget,
  useRouteTestHarness,
} from './helpers/route-harness'

useRouteTestHarness({ resetRequests: true })

const READ_FILE_ANTHROPIC_TOOL = {
  name: 'read_file',
  input_schema: { type: 'object', properties: { path: { type: 'string' } } },
}
const READ_FILE_OPENAI_TOOL = {
  type: 'function' as const,
  function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
}

function streamChunk(
  id: string,
  delta: Record<string, unknown>,
  finishReason: 'stop' | 'tool_calls' | null = null,
  usage?: CapiChatCompletionChunk['usage'],
): CapiChatCompletionChunk {
  return {
    id,
    object: 'chat.completion.chunk',
    created: 1,
    model: 'claude-sonnet-4.5',
    choices: [{ index: 0, delta: delta as CapiChatCompletionChunk['choices'][number]['delta'], finish_reason: finishReason, logprobs: null }],
    ...(usage ? { usage } : {}),
  }
}

describe('API smoke', () => {
  test.each([
    { method: 'GET', path: '/v1/token' },
    { method: 'GET', path: '/v1/usage' },
    { method: 'POST', path: '/messages' },
  ])('$method $path is not exposed', async ({ method, path }) => {
    const response = await createServer().handle(new Request(`http://localhost${path}`, { method }))
    expect(response.status).toBe(404)
  })

  test.each(['/v1/messages', '/v1/chat/completions'])('%s rejects an image-only model before inference', async (path) => {
    cacheModels(buildModelWithEndpoints('gpt-image-2.5-flare', ['/v1/images/generations', '/v1/images/edits']))
    stubCurrentTarget({
      chatCompletions: async () => {
        throw new Error('Image requests must not reach Chat Completions')
      },
    })

    const response = await postJson(createApp(), path, {
      model: 'gpt-image-2.5-flare',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'Draw a cat.' }],
    })
    const body = await response.json() as HTTPErrorBody & { type?: string }

    expect(response.status).toBe(400)
    expect(body.error).toMatchObject({ type: 'invalid_request_error', param: 'model' })
    expect(body.error.message).toContain('/images/')
    if (path === '/v1/messages')
      expect(body.type).toBe('error')
  })

  test('Responses emulator create and retrieve stay OpenAI-compatible at the public boundary', async () => {
    const app = createApp()
    const calls: Array<CapturedResponsesCall> = []
    Object.assign(getCachedConfig(), { responsesOfficialEmulator: true, responsesOfficialEmulatorTtlSeconds: 14_400 })
    cacheModels(buildModelWithEndpoints('gpt-5', ['/responses']))
    stubCurrentTarget({ responses: mockResponses(buildCompletedResponse('gpt-5', 'smoke ok', { id: 'resp_smoke_1' }), calls) })

    const createRes = await postJson(app, '/v1/responses', { model: 'gpt-5', input: [{ type: 'message', role: 'user', content: 'hello smoke' }] })
    const created = await createRes.json() as ResponsesResult

    expect(createRes.status).toBe(200)
    expect(created).toMatchObject({ id: 'resp_smoke_1', object: 'response', model: 'gpt-5', previous_response_id: null, store: true, output_text: 'smoke ok' })
    expect(created.conversation).toBeTruthy()
    expect(calls[0]?.payload.input).toEqual([{ type: 'message', role: 'user', content: 'hello smoke' }])

    const retrieveRes = await getJson(app, '/v1/responses/resp_smoke_1')
    expect(retrieveRes.status).toBe(200)
    expect(await retrieveRes.json()).toMatchObject({ id: 'resp_smoke_1', output_text: 'smoke ok', conversation: created.conversation })
  })

  test('Anthropic non-stream preserves Claude reasoning/tool semantics and CAPI cache planning', async () => {
    const calls: Array<CapturedChatCall> = []
    stubCurrentTarget({
      chatCompletions: mockNonStreamingResponse({
        id: 'msg_123',
        object: 'chat.completion',
        created: 1,
        model: 'claude-sonnet-4.5',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          logprobs: null,
          message: {
            role: 'assistant',
            content: 'I will inspect the file.',
            reasoning_text: 'Need to read src/main.ts before editing.',
            reasoning_opaque: 'opaque-state',
            encrypted_content: 'encrypted-state',
            phase: 'tool',
            copilot_annotations: { source: 'copilot' },
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/main.ts"}' } }],
          },
        }],
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 80 } },
      }, calls),
    })

    const response = await postJson(createApp(), '/v1/messages', {
      model: 'claude-sonnet-4-20250514',
      max_tokens: 256,
      system: 'You are Claude Code.',
      thinking: { type: 'enabled', budget_tokens: 4096 },
      tools: [READ_FILE_ANTHROPIC_TOOL],
      messages: [{ role: 'assistant', content: 'I can continue from the previous step.' }, { role: 'user', content: 'Inspect src/main.ts' }],
    })
    const json = await response.json() as AnthropicResponse

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload).toMatchObject({ model: 'claude-sonnet-5.5', reasoning_effort: 'low', thinking_budget: 4096 })
    expect(calls[0]?.payload.stream_options).toBeUndefined()
    expect(calls[0]?.options?.initiator).toBe('agent')
    expect(calls[0]?.options?.requestContext?.interactionType).toBe('conversation-agent')
    expectCacheCheckpoints(calls[0]!.payload)
    expect(json).toMatchObject({ stop_reason: 'tool_use', usage: { input_tokens: 40, cache_read_input_tokens: 80 } })
    expect(json.content).toMatchObject([
      { type: 'thinking', thinking: 'Need to read src/main.ts before editing.' },
      { type: 'text', text: 'I will inspect the file.' },
      { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'src/main.ts' } },
    ])
  })

  test('Anthropic streaming emits official SSE events while keeping Claude stream usage and tool deltas', async () => {
    const calls: Array<CapturedChatCall> = []
    stubCurrentTarget({
      chatCompletions: mockStreamingResponse([
        streamChunk('stream_123', { reasoning_text: 'Need a tool before answering.' }),
        streamChunk('stream_123', { content: 'I will read the file.' }),
        streamChunk('stream_123', { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file' } }] }),
        streamChunk('stream_123', { tool_calls: [{ index: 0, function: { arguments: '{"path":"src/main.ts"}' } }] }, 'tool_calls', { prompt_tokens: 90, completion_tokens: 12, total_tokens: 102, prompt_tokens_details: { cached_tokens: 50 } }),
        '[DONE]',
      ], calls),
    })

    const response = await postJson(createApp(), '/v1/messages', {
      model: 'claude-sonnet-4.5',
      max_tokens: 256,
      stream: true,
      thinking: { type: 'adaptive' },
      tools: [READ_FILE_ANTHROPIC_TOOL],
      messages: [{ role: 'user', content: 'Inspect src/main.ts' }],
    })
    const events = parseSse(await response.text())

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload).toMatchObject({ stream_options: { include_usage: true }, reasoning_effort: 'medium', thinking_budget: 24000 })
    expect(calls[0]?.payload.tools?.[0]?.copilot_cache_control).toEqual({ type: 'ephemeral' })
    expect(calls[0]?.payload.messages.every(m => m.copilot_cache_control == null)).toBe(true)
    expect(events.some(e => e.event === 'message_start')).toBe(true)
    expect(events.some(e => e.event === 'content_block_start')).toBe(true)
    for (const needle of ['"type":"thinking_delta"', '"partial_json":"{\\"path\\":\\"src/main.ts\\"}"', '"cache_read_input_tokens":50', '"stop_reason":"tool_use"'])
      expect(events.some(e => e.data?.includes(needle))).toBe(true)
    expect(events.at(-1)?.event).toBe('message_stop')
  })

  test('Anthropic requests consume subagent markers and preserve root session context', async () => {
    const calls: Array<CapturedChatCall> = []
    stubCurrentTarget({ chatCompletions: mockNonStreamingResponse(buildChatReply('claude-sonnet-4.5', 'done', { id: 'msg_subagent' }), calls) })
    const marker = '<system-reminder>\nSubagentStart hook additional context: __SUBAGENT_MARKER__{"session_id":"subagent-session-1","agent_id":"subagent-session-1","agent_type":"opencode-subagent"}\n</system-reminder>'

    const response = await postJson(createApp(), '/v1/messages', {
      model: 'claude-sonnet-4.5',
      max_tokens: 256,
      messages: [{ role: 'user', content: `${marker}\nInspect src/main.ts` }],
    }, { 'x-session-id': 'root-session-1' })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options?.initiator).toBe('agent')
    expect(calls[0]?.options?.requestContext).toMatchObject({
      interactionType: 'conversation-subagent',
      agentTaskId: 'subagent-session-1',
      clientSessionId: 'root-session-1',
    })
    expect(calls[0]?.payload.messages[0]?.content).toBe('Inspect src/main.ts')
  })

  test('OpenAI non-stream keeps public schema clean while sharing Claude planning core', async () => {
    const calls: Array<CapturedChatCall> = []
    stubCurrentTarget({
      chatCompletions: mockNonStreamingResponse({
        id: 'chatcmpl_123',
        object: 'chat.completion',
        created: 1,
        model: 'claude-sonnet-4.5',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          logprobs: null,
          message: {
            role: 'assistant',
            content: 'Running the tool now.',
            reasoning_text: 'Need to inspect the file first.',
            reasoning_opaque: 'opaque-state',
            encrypted_content: 'encrypted-state',
            phase: 'tool',
            copilot_annotations: { source: 'copilot' },
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/main.ts"}' } }],
          },
        }],
        usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80, prompt_tokens_details: { cached_tokens: 30 } },
      }, calls),
    })

    const response = await postJson(createApp(), '/v1/chat/completions', {
      model: 'claude-sonnet-4.5',
      thinking_budget: 12000,
      reasoning_effort: 'high',
      response_format: { type: 'json_object' },
      seed: 7,
      messages: [{ role: 'developer', content: 'Follow repo conventions.' }, { role: 'user', content: 'Open src/main.ts' }],
      tools: [READ_FILE_OPENAI_TOOL],
    }, { 'x-client-session-id': 'client-session-1', 'x-interaction-id': 'interaction-1' })
    const json = await response.json() as ChatCompletionResponse

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload).toMatchObject({ max_tokens: 8192, reasoning_effort: 'high', thinking_budget: 12000, response_format: { type: 'json_object' }, seed: 7 })
    expect(calls[0]?.options?.initiator).toBe('user')
    expect(calls[0]?.options?.requestContext).toMatchObject({ interactionType: 'conversation-user', interactionId: 'interaction-1', clientSessionId: 'client-session-1' })
    expectCacheCheckpoints(calls[0]!.payload)

    const msg = json.choices[0]!.message
    expect(msg.content).toBe('Running the tool now.')
    expect(msg.tool_calls).toEqual([{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/main.ts"}' } }])
    for (const privateKey of ['reasoning_text', 'reasoning_opaque', 'encrypted_content', 'copilot_annotations'])
      expect(Object.hasOwn(msg as object, privateKey)).toBe(false)
  })

  test('OpenAI route rejects malformed completion options before upstream call', async () => {
    const app = createApp()
    const calls: Array<CapturedChatCall> = []
    stubCurrentTarget({ chatCompletions: mockNonStreamingResponse(buildChatReply('claude-sonnet-4.5', '', { id: 'chatcmpl_unused', choices: [] }), calls) })

    const badOpts = await postJson(app, '/v1/chat/completions', { model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'Open src/main.ts' }], n: '2', response_format: { type: 'json_schema' } })
    expect(badOpts.status).toBe(400)
    expect(await badOpts.text()).toContain('Invalid request payload')

    const badTopK = await postJson(app, '/v1/chat/completions', { model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'Open src/main.ts' }], top_k: 40 })
    expect(badTopK.status).toBe(400)
    expect(await badTopK.text()).toContain('top_k is not supported by the OpenAI Chat Completions API')
    expect(calls).toHaveLength(0)
  })

  test('OpenAI embeddings preserves public schema while normalizing Copilot upstream input shape', async () => {
    const calls: Array<CapturedEmbeddingCall> = []
    const expected: EmbeddingResponse = { object: 'list', model: 'text-embedding-3-small', data: [{ object: 'embedding', embedding: [0.11, 0.22, 0.33], index: 0 }], usage: { prompt_tokens: 1, total_tokens: 1 } }
    stubCurrentTarget({ embeddings: mockEmbeddings(expected, calls) })

    const response = await postJson(createApp(), '/v1/embeddings', { model: 'text-embedding-3-small', input: 'hello', dimensions: 256, encoding_format: 'float', user: 'smoke-user' })
    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(await response.json()).toEqual(expected)
  })

  test('OpenAI models returns the official list schema for cached Copilot models', async () => {
    cacheModels(
      buildModel('claude-sonnet-4.5', { vendor: 'Anthropic', name: 'Claude Sonnet 4.5' }),
      buildModel('text-embedding-3-small', { vendor: 'Azure OpenAI', name: 'Embedding V3 small' }),
    )
    const response = await getJson(createApp(), '/v1/models')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      object: 'list',
      has_more: false,
      data: [
        { id: 'claude-sonnet-4.5', object: 'model', type: 'model', created: 0, created_at: '1970-01-01T00:00:00.000Z', owned_by: 'Anthropic', display_name: 'Claude Sonnet 4.5' },
        { id: 'text-embedding-3-small', object: 'model', type: 'model', created: 0, created_at: '1970-01-01T00:00:00.000Z', owned_by: 'Azure OpenAI', display_name: 'Embedding V3 small' },
      ],
    })
  })

  test('GET /models is covered by the request guard', async () => {
    const app = createApp()
    cacheModels(buildModel('claude-sonnet-4.5'))
    authStore.rateLimitSeconds = 3600
    authStore.rateLimitWait = false

    expect((await getJson(app, '/v1/models')).status).toBe(200)
    expect((await getJson(app, '/v1/models')).status).toBe(429)
  })

  test('OpenAI streaming preserves public reasoning_text but does not leak Copilot-private fields', async () => {
    const calls: Array<CapturedChatCall> = []
    stubCurrentTarget({
      chatCompletions: mockStreamingResponse([
        streamChunk('chatcmpl_stream_1', { role: 'assistant', reasoning_text: 'Need to inspect before writing.', reasoning_opaque: 'opaque-state', encrypted_content: 'encrypted-state', phase: 'tool', copilot_annotations: { source: 'copilot' } }),
        streamChunk('chatcmpl_stream_1', { content: 'I will run the tool.', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/main.ts"}' } }] }, 'tool_calls', { prompt_tokens: 70, completion_tokens: 12, total_tokens: 82, prompt_tokens_details: { cached_tokens: 35 } }),
        '[DONE]',
      ], calls),
    })

    const response = await postJson(createApp(), '/v1/chat/completions', {
      model: 'claude-sonnet-4.5',
      stream: true,
      thinking_budget: 8000,
      messages: [{ role: 'user', content: 'Inspect src/main.ts' }],
      tools: [READ_FILE_OPENAI_TOOL],
    })
    const chunks = parseSse(await response.text())
      .map(e => e.data)
      .filter((d): d is string => Boolean(d) && d !== '[DONE]')
      .map(d => JSON.parse(d) as ChatCompletionChunk)

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload).toMatchObject({ stream_options: { include_usage: true }, reasoning_effort: 'low', thinking_budget: 8000 })
    const firstDelta = chunks[0]!.choices[0]!.delta
    expect(firstDelta.reasoning_text).toBe('Need to inspect before writing.')
    for (const privateKey of ['reasoning_opaque', 'encrypted_content', 'copilot_annotations'])
      expect(Object.hasOwn(firstDelta as object, privateKey)).toBe(false)
    expect(chunks[1]?.choices[0]?.delta.tool_calls?.[0]?.function?.name).toBe('read_file')
    expect(chunks[1]?.choices[0]?.finish_reason).toBe('tool_calls')
    expect(chunks[1]?.usage?.prompt_tokens_details?.cached_tokens).toBe(35)
  })

  test('Decisions translates a valid predicate and rejects unsupported evidence before upstream', async () => {
    cacheModels(buildModel('microsoft-decision-1', { vendor: 'microsoft', supported_endpoints: ['/v1/systemone'] }))
    const calls: Array<CapturedDecisionsCall> = []
    stubCurrentTarget({ systemOne: mockSystemOne({ model: 'microsoft-decision-1', answers: { q0: { type: 'noul', noul: 0.82 } }, usage: { input_tokens: 3, output_tokens: 1 } }, calls) })
    const app = createApp('decisions')
    const validBody = { model: 'microsoft-decision-1', input: 'Customer asks for a refund.', questions: [{ type: 'predicate', name: 'refund', instructions: 'Is the customer asking for a refund?' }] }

    const response = await postJson(app, '/v1/decisions', validBody)
    expect(response.status).toBe(200)
    expect(await response.json() as DecisionsResponse).toMatchObject({
      model: 'microsoft-decision-1',
      answers: [{ type: 'predicate', name: 'refund', probability: 0.82 }],
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload).toMatchObject({ model: 'microsoft-decision-1', state: 'Customer asks for a refund.', questions: { q0: { type: 'noul', instructions: 'Is the customer asking for a refund?' } } })

    const rejected = await postJson(app, '/v1/decisions', { ...validBody, questions: [{ type: 'predicate', instructions: [{ type: 'input_image', image_url: 'https://example.invalid/probe.png' }] }] })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ error: { type: 'translation_error', code: 'unsupported_decisions_image', message: 'Image input is not supported by System One models.' } })
    expect(calls).toHaveLength(1)
  })

  test('System One serves both public paths and rejects Decisions-only models', async () => {
    const body = { model: 'microsoft-decision-1', state: { text: 'I want a refund' }, questions: { refund: { type: 'noul' as const, instructions: 'Is the customer asking for a refund?' } } }
    const upstream = { model: 'microsoft-decision-1.1', answers: { refund: { type: 'noul', noul: 1 } }, usage: { input_tokens: 10, output_tokens: 0 } }
    cacheModels(
      buildModelWithEndpoints(body.model, ['/v1/systemone']),
      buildModelWithEndpoints('gpt-6-luna-decisions', ['/v1/decisions']),
    )
    const calls: Array<CapturedDecisionsCall> = []
    stubCurrentTarget({ systemOne: mockSystemOne(upstream, calls) })
    const app = createServer()

    for (const path of ['/systemone', '/v1/systemone']) {
      const res = await postJson(app, path, body)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual(upstream)
    }

    const rejected = await postJson(app, '/v1/systemone', { ...body, model: 'gpt-6-luna-decisions' })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toEqual({ error: { type: 'invalid_request_error', param: 'model', message: 'The selected model does not support the systemone endpoint.' } })
    expect(calls.map(c => c.payload)).toEqual([body, body])
  })

  test('Decisions passes a native model public body and response through', async () => {
    cacheModels(buildModelWithEndpoints('gpt-6-luna-decisions', ['/v1/decisions']))
    const payloads: Array<unknown> = []
    const upstream = {
      model: 'gpt-6-luna',
      answers: [{ type: 'predicate', name: 'refund', probability: 0.82 }],
      usage: { input_tokens: 3, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 3 },
    }
    stubCurrentTarget({
      decisions: async (payload) => {
        payloads.push(payload)
        return upstream
      },
    })
    const body = {
      model: 'gpt-6-luna-decisions',
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }],
      questions: [{ type: 'predicate', name: 'refund', instructions: 'Is the customer asking for a refund?' }],
      safety_identifier: 'user-1',
    }

    const response = await postJson(createServer(), '/v1/decisions', body)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(upstream)
    expect(payloads).toEqual([body])
  })
})

describe('health endpoint', () => {
  test.each([
    { name: 'GET /health returns 200 with full status when token and models are present', clearToken: false, clearModels: false, expected: { status: 'ok', copilotToken: true, modelsLoaded: true, version: VERSION } },
    { name: 'GET /health reports copilotToken false when token is cleared', clearToken: true, clearModels: false, expected: { status: 'ok', copilotToken: false, modelsLoaded: true } },
    { name: 'GET /health reports modelsLoaded false when models are cleared', clearToken: false, clearModels: true, expected: { status: 'ok', copilotToken: true, modelsLoaded: false } },
    { name: 'GET /health reports both false when token and models are absent', clearToken: true, clearModels: true, expected: { copilotToken: false, modelsLoaded: false } },
  ])('$name', async ({ clearToken, clearModels, expected }) => {
    if (clearToken)
      authStore.copilotToken = undefined
    if (clearModels)
      modelCache.clearModels()

    const response = await getJson(createServer(), '/health')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject(expected)
  })

  test('GET / returns server running message', async () => {
    const response = await getJson(createServer(), '/')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('Server running')
  })
})
