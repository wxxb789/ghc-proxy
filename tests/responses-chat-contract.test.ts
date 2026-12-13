import type { CapturedChatCall, CapturedResponsesCall } from './helpers'
import type { ResponsesResult } from '~/types'

import { describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { TerminalUpstreamRecoveryError } from '~/clients/upstream-queue'
import { compileAccountRouting } from '~/lib/account-routing'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import { createServer } from '~/server'
import { authStore, configureAccountRuntimes, createAccountRuntime, getCurrentAccountName, modelCache, runtimeStore } from '~/state'
import { buildModel, buildModelsResponse, buildResponsesResult, mockNonStreamingResponse, mockResponses } from './helpers'
import {
  cacheChatOnlyModel,
  cacheNativeResponsesModel,
  enableResponsesBridge,
  postBridge,
  textChatResponse,
  toolChatResponse,
  useResponsesBridgeHarness,
} from './helpers/responses-chat-bridge'

useResponsesBridgeHarness()

describe('Responses Chat bridge route contract', () => {
  test.each(['/responses', '/v1/responses'])('%s translates text and exposes the Responses envelope', async (path) => {
    enableResponsesBridge()
    cacheChatOnlyModel()
    const calls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createChatCompletions = mockNonStreamingResponse(textChatResponse('chat-only', 'hello from chat'), calls)

    const response = await postBridge({ model: 'chat-only', instructions: 'Be concise.', input: 'hello', temperature: 0.4, top_p: 0.8 }, path)
    const body = await response.json() as ResponsesResult

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ object: 'response', status: 'completed', model: 'chat-only', output_text: 'hello from chat' })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload.messages).toEqual([
      { role: 'system', content: 'Be concise.', copilot_cache_control: { type: 'ephemeral' } },
      { role: 'user', content: 'hello' },
    ])
    const requests = runtimeStore.requests.snapshot()
    expect([...requests.active, ...requests.recent]).toContainEqual(expect.objectContaining({
      selectedStrategy: 'responses-chat-completions',
      effectiveModel: 'chat-only',
    }))
  })

  test('translates parallel namespaced function calls and reverses the aliases in JSON output', async () => {
    enableResponsesBridge()
    cacheChatOnlyModel()
    const calls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createChatCompletions = (async (payload, options) => {
      calls.push({ payload, options })
      const aliases = payload.tools?.map(t => t.function.name) ?? []
      return toolChatResponse('chat-only', [
        { id: 'up_weather', name: aliases[0] ?? '', arguments: '{"city":"Paris"}' },
        { id: 'up_docs', name: aliases[1] ?? '', arguments: '{"query":"proxy"}' },
      ])
    }) as typeof CopilotClient.prototype.createChatCompletions

    const response = await postBridge({
      model: 'chat-only',
      parallel_tool_calls: true,
      tools: [
        { type: 'function', name: 'lookup', namespace: 'weather', description: 'Look up weather.', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
        { type: 'function', name: 'lookup', namespace: 'docs', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
      ],
      input: [
        { type: 'message', role: 'user', content: 'Use both tools.' },
        { type: 'function_call', call_id: 'old_weather', name: 'lookup', namespace: 'weather', arguments: '{"city":"Paris"}' },
        { type: 'function_call', call_id: 'old_docs', name: 'lookup', namespace: 'docs', arguments: '{"query":"proxy"}' },
        { type: 'function_call_output', call_id: 'old_docs', output: 'docs result' },
        { type: 'function_call_output', call_id: 'old_weather', output: 'weather result' },
      ],
    })
    const body = await response.json() as ResponsesResult

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload.parallel_tool_calls).toBe(true)
    expect(calls[0]?.payload.tools).toHaveLength(2)
    expect(calls[0]?.payload.tools?.[0]?.function.name).not.toBe(calls[0]?.payload.tools?.[1]?.function.name)
    expect(calls[0]?.payload.messages.filter(m => m.role === 'tool')).toHaveLength(2)
    expect(body.output.filter(i => i.type === 'function_call')).toHaveLength(2)
    expect(body.output).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'function_call', name: 'lookup', namespace: 'weather', arguments: '{"city":"Paris"}' }),
      expect.objectContaining({ type: 'function_call', name: 'lookup', namespace: 'docs', arguments: '{"query":"proxy"}' }),
    ]))
  })

  test('round-trips a plain custom text tool through the JSON input wrapper', async () => {
    enableResponsesBridge()
    cacheChatOnlyModel()
    const calls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createChatCompletions = (async (payload, options) => {
      calls.push({ payload, options })
      return toolChatResponse('chat-only', [{ id: 'up_custom', name: payload.tools?.[0]?.function.name ?? '', arguments: JSON.stringify({ input: 'title: hello' }) }])
    }) as typeof CopilotClient.prototype.createChatCompletions

    const response = await postBridge({
      model: 'chat-only',
      tools: [{ type: 'custom', name: 'write_note', namespace: 'codex' }],
      input: [
        { type: 'message', role: 'user', content: 'Write a note.' },
        { type: 'custom_tool_call', call_id: 'custom_old', name: 'write_note', namespace: 'codex', input: 'title: old' },
        { type: 'custom_tool_call_output', call_id: 'custom_old', output: 'written' },
      ],
    })
    const body = await response.json() as ResponsesResult

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.tools?.[0]?.function.parameters).toEqual({ type: 'object', properties: { input: { type: 'string' } }, required: ['input'] })
    expect(calls[0]?.payload.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: 'custom_old', content: 'written' })]))
    expect(body.output).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'custom_tool_call', name: 'write_note', namespace: 'codex', input: 'title: hello' })]))
  })

  test('preserves images, sampling, JSON mode, minimal reasoning, user, and explicit false parallel calls', async () => {
    enableResponsesBridge()
    const model = cacheChatOnlyModel('vision-chat', {
      capabilities: {
        ...buildModel('vision-chat').capabilities,
        supports: { ...buildModel('vision-chat').capabilities.supports, vision: true, reasoning_effort: ['minimal'], structured_outputs: false },
      },
    })
    model.capabilities.limits.vision = { max_prompt_images: 2, supported_media_types: ['image/png'] }
    modelCache.cacheModels(buildModelsResponse(model))
    const calls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createChatCompletions = mockNonStreamingResponse(textChatResponse('vision-chat', '{"ok":true}'), calls)

    const response = await postBridge({
      model: 'vision-chat',
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Inspect these.' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
          { type: 'input_image', image_url: 'https://example.test/image.png', detail: 'low' },
        ],
      }],
      temperature: 0.2,
      top_p: 0.7,
      max_output_tokens: 12,
      parallel_tool_calls: false,
      reasoning: { effort: 'minimal' },
      text: { format: { type: 'json_object' } },
      user: 'user-1',
      prompt_cache_key: 'cache-1',
    })

    expect(response.status).toBe(200)
    expect((await response.json() as ResponsesResult).output_text).toBe('{"ok":true}')
    expect(calls[0]?.payload).toMatchObject({
      model: 'vision-chat',
      temperature: 0.2,
      top_p: 0.7,
      max_tokens: 12,
      parallel_tool_calls: false,
      reasoning_effort: 'minimal',
      response_format: { type: 'json_object' },
      user: 'user-1',
    })
    expect(calls[0]?.payload).not.toHaveProperty('prompt_cache_key')
    expect(calls[0]?.payload.messages[0]?.content).toEqual([
      { type: 'text', text: 'Inspect these.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
      { type: 'image_url', image_url: { url: 'https://example.test/image.png', detail: 'low' } },
    ])
  })

  test('keeps PR82 nullable and optional function output fields on the native dual-endpoint path', async () => {
    enableResponsesBridge()
    cacheNativeResponsesModel('dual', ['/responses', '/chat/completions'])
    const nativeCalls: Array<CapturedResponsesCall> = []
    const chatCalls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createResponses = mockResponses(buildResponsesResult({ model: 'dual', status: 'completed', output_text: 'native' }), nativeCalls)
    CopilotClient.prototype.createChatCompletions = mockNonStreamingResponse(textChatResponse('dual', 'wrong path'), chatCalls)

    const inputItem = { type: 'function_call_output', id: 'fco_codex_app_1', name: 'send_message_to_thread', namespace: 'codex_app', call_id: null, status: null, output: 'sent' }
    const response = await postBridge({ model: 'dual', input: [inputItem] })

    expect(response.status).toBe(200)
    expect(nativeCalls).toHaveLength(1)
    expect(chatCalls).toHaveLength(0)
    expect(nativeCalls[0]?.payload.input).toEqual([inputItem])
  })

  test.each([
    { name: 'unsupported hosted web search', modelId: 'chat-only', structured: true, requireMessage: true, body: { tools: [{ type: 'web_search' }], input: 'hello' } },
    { name: 'unsupported compaction input', modelId: 'chat-only', structured: true, requireMessage: true, body: { input: [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque' }] } },
    { name: 'strict function tools without structured-output capability', modelId: 'gemini-chat', structured: false, requireMessage: false, body: { tools: [{ type: 'function', name: 'lookup', strict: true, parameters: { type: 'object', properties: { key: { type: 'string' } } } }], input: 'lookup' } },
    { name: 'missing call_id on bridge', modelId: 'chat-only', structured: true, requireMessage: false, body: { input: [{ type: 'function_call_output', output: 'orphan' }] } },
    { name: 'unbound call_id on bridge', modelId: 'chat-only', structured: true, requireMessage: false, body: { input: [{ type: 'function_call_output', call_id: 'missing', output: 'orphan' }] } },
  ])('rejects $name before Chat dispatch', async ({ modelId, structured, requireMessage, body }) => {
    enableResponsesBridge()
    const model = cacheChatOnlyModel(modelId)
    if (!structured)
      model.capabilities.supports.structured_outputs = false
    const calls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createChatCompletions = mockNonStreamingResponse(textChatResponse(modelId, 'must not run'), calls)

    const response = await postBridge({ model: modelId, ...body })
    expect(response.status).toBe(400)
    expect(calls).toHaveLength(0)
    if (requireMessage) {
      const result = await response.json() as { error?: { message?: string } }
      expect(result.error?.message).toBeTruthy()
    }
  })

  test('emulator persists generated function/custom output and reconstructs previous_response_id history', async () => {
    enableResponsesBridge()
    getCachedConfig().responsesOfficialEmulator = true
    cacheChatOnlyModel()
    const calls: Array<CapturedChatCall> = []
    let turn = 0
    CopilotClient.prototype.createChatCompletions = (async (payload, options) => {
      calls.push({ payload, options })
      if (turn++ > 0)
        return textChatResponse('chat-only', 'continued', 'chat_emu_2')
      const aliases = payload.tools?.map(t => t.function.name) ?? []
      return toolChatResponse('chat-only', [
        { id: 'up_fn', name: aliases[0] ?? '', arguments: '{"city":"Paris"}' },
        { id: 'up_custom', name: aliases[1] ?? '', arguments: JSON.stringify({ input: 'freeform' }) },
      ], 'chat_emu_1')
    }) as typeof CopilotClient.prototype.createChatCompletions

    const tools = [
      { type: 'function', name: 'lookup', namespace: 'weather', parameters: { type: 'object' } },
      { type: 'custom', name: 'write_note', namespace: 'codex' },
    ]
    const first = await postBridge({ model: 'chat-only', tools, input: 'start' })
    const firstBody = await first.json() as ResponsesResult

    expect(first.status).toBe(200)
    expect(firstBody.store).toBe(true)
    expect(firstBody.output).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'function_call', name: 'lookup', namespace: 'weather' }),
      expect.objectContaining({ type: 'custom_tool_call', name: 'write_note', namespace: 'codex', input: 'freeform' }),
    ]))

    expect((await createServer().handle(new Request(`http://localhost/v1/responses/${firstBody.id}`))).status).toBe(200)
    expect((await createServer().handle(new Request(`http://localhost/v1/responses/${firstBody.id}/input_items`))).status).toBe(200)
    expect((await postBridge({ model: 'chat-only', previous_response_id: firstBody.id, input: 'follow-up without tool results' })).status).toBe(400)
    expect(calls).toHaveLength(1)

    const second = await postBridge({
      model: 'chat-only',
      previous_response_id: firstBody.id,
      tools,
      input: [
        { type: 'function_call_output', call_id: 'up_fn', output: 'clear weather' },
        { type: 'custom_tool_call_output', call_id: 'up_custom', output: 'saved' },
        { type: 'message', role: 'user', content: 'follow-up' },
      ],
    })
    expect(second.status).toBe(200)
    expect((await second.json() as ResponsesResult).output_text).toBe('continued')
    expect(calls).toHaveLength(2)
    expect(calls[1]?.payload.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user'])
    expect(calls[1]?.payload.messages.at(-1)?.content).toBe('follow-up')
  })

  test('emulator store=false does not make bridge responses retrievable', async () => {
    enableResponsesBridge()
    getCachedConfig().responsesOfficialEmulator = true
    cacheChatOnlyModel()
    const calls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createChatCompletions = mockNonStreamingResponse(textChatResponse('chat-only', 'ephemeral', 'chat_nostore'), calls)
    CopilotClient.prototype.getResponse = (() => {
      throw new Error('getResponse must not be called when the emulator is enabled')
    }) as typeof CopilotClient.prototype.getResponse
    CopilotClient.prototype.getResponseInputItems = (() => {
      throw new Error('getResponseInputItems must not be called when the emulator is enabled')
    }) as typeof CopilotClient.prototype.getResponseInputItems

    const create = await postBridge({ model: 'chat-only', store: false, input: 'ephemeral' })
    const body = await create.json() as ResponsesResult

    expect(create.status).toBe(200)
    expect(body.store).toBe(false)
    expect((await createServer().handle(new Request(`http://localhost/v1/responses/${body.id}`))).status).toBe(404)
    expect((await createServer().handle(new Request(`http://localhost/v1/responses/${body.id}/input_items`))).status).toBe(404)
    expect(calls).toHaveLength(1)
  })

  test('account-routed emulator state and bridge calls stay isolated by current runtime', async () => {
    enableResponsesBridge()
    getCachedConfig().responsesOfficialEmulator = true
    const defaultRuntime = createAccountRuntime('default', { copilotToken: 'copilot-default' })
    const account1Runtime = createAccountRuntime('account1', { copilotToken: 'copilot-account1' })
    for (const rt of [defaultRuntime, account1Runtime])
      rt.models.cacheModels(buildModelsResponse(buildModel('chat-only', { supported_endpoints: ['/chat/completions'] })))
    configureAccountRuntimes(
      compileAccountRouting({ baseHostname: 'localhost', defaultAccount: 'default', hostnames: { 'default.localhost': 'default', 'account1.localhost': 'account1' } }, ['default', 'account1']),
      [defaultRuntime, account1Runtime],
    )

    const calls: Array<{ account: string, token: string | undefined }> = []
    CopilotClient.prototype.createChatCompletions = (async (payload) => {
      calls.push({ account: getCurrentAccountName(), token: authStore.copilotToken })
      return textChatResponse(payload.model, authStore.copilotToken ?? '', authStore.copilotToken === 'copilot-default' ? 'resp_default' : 'resp_account1')
    }) as typeof CopilotClient.prototype.createChatCompletions

    const app = createServer()
    const [defaultRes, account1Res] = await Promise.all([
      app.handle(new Request('http://localhost/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'chat-only', input: 'default' }) })),
      app.handle(new Request('http://account1.localhost/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'chat-only', input: 'account1' }) })),
    ])
    const defaultBody = await defaultRes.json() as ResponsesResult
    const account1Body = await account1Res.json() as ResponsesResult

    expect(defaultRes.status).toBe(200)
    expect(account1Res.status).toBe(200)
    expect(defaultBody.id).toMatch(/^resp_/)
    expect(account1Body.id).toMatch(/^resp_/)
    expect(defaultBody.id).not.toBe(account1Body.id)
    expect(calls.map(c => c.account).sort()).toEqual(['account1', 'default'])
    expect(calls.map(c => c.token).sort()).toEqual(['copilot-account1', 'copilot-default'])

    expect((await app.handle(new Request(`http://localhost/v1/responses/${defaultBody.id}`))).status).toBe(200)
    expect((await app.handle(new Request(`http://localhost/v1/responses/${account1Body.id}`))).status).toBe(404)
    expect((await app.handle(new Request(`http://account1.localhost/v1/responses/${defaultBody.id}`))).status).toBe(404)
    expect((await app.handle(new Request('http://account1.localhost/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'chat-only', previous_response_id: defaultBody.id, input: 'must fail locally' }),
    }))).status).toBe(400)
    expect(calls).toHaveLength(2)
  })
})

describe('Responses Chat bridge overload fallback', () => {
  test('retries a Chat-only source through a Chat-only target with a fresh namespaced tool map', async () => {
    enableResponsesBridge()
    getCachedConfig().overloadFallbacks = { source: 'target' }
    modelCache.cacheModels(buildModelsResponse(
      buildModel('source', { supported_endpoints: ['/chat/completions'] }),
      buildModel('target', { supported_endpoints: ['/chat/completions'] }),
    ))
    const chatCalls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createChatCompletions = (async (payload, options) => {
      chatCalls.push({ payload, options })
      if (chatCalls.length === 1) {
        throw new TerminalUpstreamRecoveryError(
          new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }),
          { requestId: 'chat-chat-overload', retryCount: 1, sourceModel: 'source' },
        )
      }
      return toolChatResponse('target', [{ id: 'target_lookup', name: payload.tools?.[0]?.function.name ?? '', arguments: '{"city":"Paris"}' }], 'chat_target_tools')
    }) as typeof CopilotClient.prototype.createChatCompletions

    const response = await postBridge({
      model: 'source',
      tools: [{ type: 'function', name: 'lookup', namespace: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
      input: 'weather in Paris',
    })
    const body = await response.json() as ResponsesResult

    expect(response.status).toBe(200)
    expect(chatCalls.map(c => c.payload.model)).toEqual(['source', 'target'])
    expect(chatCalls[0]?.payload.tools?.[0]?.function.name).toBe('weather__lookup')
    expect(chatCalls[1]?.payload.tools?.[0]?.function.name).toBe('weather__lookup')
    expect(body.model).toBe('target')
    expect(body.output).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'function_call', call_id: 'target_lookup', name: 'lookup', namespace: 'weather', arguments: '{"city":"Paris"}' }),
    ]))
    expect([...runtimeStore.requests.snapshot().active, ...runtimeStore.requests.snapshot().recent]).toContainEqual(expect.objectContaining({
      requestedModel: 'source',
      effectiveModel: 'target',
      selectedStrategy: 'responses-chat-completions',
    }))
  })

  test('retries a native source through a Chat-only target for JSON mode and discloses the target model', async () => {
    enableResponsesBridge()
    getCachedConfig().overloadFallbacks = { source: 'target' }
    const target = buildModel('target', { supported_endpoints: ['/chat/completions'] })
    target.capabilities.supports.structured_outputs = false
    modelCache.cacheModels(buildModelsResponse(buildModel('source', { supported_endpoints: ['/responses'] }), target))
    const nativeCalls: Array<CapturedResponsesCall> = []
    const chatCalls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createResponses = (async (payload, options) => {
      nativeCalls.push({ payload, options })
      throw new TerminalUpstreamRecoveryError(
        new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }),
        { requestId: 'responses-chat-overload', retryCount: 1, sourceModel: 'source' },
      )
    }) as typeof CopilotClient.prototype.createResponses
    CopilotClient.prototype.createChatCompletions = mockNonStreamingResponse(textChatResponse('target', '{"ok":true}', 'chat_target'), chatCalls)

    const response = await postBridge({ model: 'source', text: { format: { type: 'json_object' } }, input: 'hello' })
    const body = await response.json() as ResponsesResult

    expect(response.status).toBe(200)
    expect(body).toMatchObject({ model: 'target', output_text: '{"ok":true}' })
    expect(nativeCalls.map(c => c.payload.model)).toEqual(['source'])
    expect(chatCalls.map(c => c.payload.model)).toEqual(['target'])
    expect([...runtimeStore.requests.snapshot().active, ...runtimeStore.requests.snapshot().recent]).toContainEqual(expect.objectContaining({
      requestedModel: 'source',
      effectiveModel: 'target',
      selectedStrategy: 'responses-chat-completions',
    }))
  })

  test('preserves the source 529 when a hosted tool would be unsupported by the Chat target', async () => {
    enableResponsesBridge()
    getCachedConfig().overloadFallbacks = { source: 'target' }
    modelCache.cacheModels(buildModelsResponse(
      buildModel('source', { supported_endpoints: ['/responses'] }),
      buildModel('target', { supported_endpoints: ['/chat/completions'] }),
    ))
    const nativeCalls: Array<CapturedResponsesCall> = []
    const chatCalls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createResponses = (async (payload, options) => {
      nativeCalls.push({ payload, options })
      throw new TerminalUpstreamRecoveryError(
        new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }, { headers: { 'retry-after': '4' } }),
        { requestId: 'responses-chat-hosted-reject', retryCount: 1, sourceModel: 'source' },
      )
    }) as typeof CopilotClient.prototype.createResponses
    CopilotClient.prototype.createChatCompletions = mockNonStreamingResponse(textChatResponse('target', 'must not run'), chatCalls)

    const response = await postBridge({ model: 'source', tools: [{ type: 'web_search' }], input: 'hello' })
    expect(response.status).toBe(529)
    expect(response.headers.get('retry-after')).toBe('4')
    expect(nativeCalls).toHaveLength(1)
    expect(chatCalls).toHaveLength(0)
  })

  test('keeps a native target on the native Responses strategy during overload fallback', async () => {
    enableResponsesBridge()
    getCachedConfig().overloadFallbacks = { source: 'target' }
    modelCache.cacheModels(buildModelsResponse(
      buildModel('source', { supported_endpoints: ['/responses'] }),
      buildModel('target', { supported_endpoints: ['/responses'] }),
    ))
    const nativeCalls: Array<CapturedResponsesCall> = []
    const chatCalls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createResponses = (async (payload, options) => {
      nativeCalls.push({ payload, options })
      if (nativeCalls.length === 1) {
        throw new TerminalUpstreamRecoveryError(
          new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }),
          { requestId: 'responses-native-target', retryCount: 1, sourceModel: 'source' },
        )
      }
      return buildResponsesResult({ model: 'target', status: 'completed', output_text: 'native target' })
    }) as typeof CopilotClient.prototype.createResponses
    CopilotClient.prototype.createChatCompletions = mockNonStreamingResponse(textChatResponse('target', 'wrong strategy'), chatCalls)

    const response = await postBridge({ model: 'source', input: 'hello' })
    expect(response.status).toBe(200)
    expect((await response.json() as ResponsesResult).model).toBe('target')
    expect(nativeCalls.map(c => c.payload.model)).toEqual(['source', 'target'])
    expect(chatCalls).toHaveLength(0)
  })
})
