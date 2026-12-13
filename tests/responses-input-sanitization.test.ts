import type {
  CapturedCreateResponseInputTokensCall,
  CapturedDeleteResponseCall,
  CapturedGetResponseCall,
  CapturedGetResponseInputItemsCall,
  CapturedResponsesCall,
} from './helpers'
import type { ResponsesPayload } from '~/types'

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import { PATHS } from '~/lib/paths'
import { createResponsesPassthroughStrategy } from '~/routes/responses/strategy'
import { runtimeStore } from '~/state'
import {
  buildResponsesResult,
  buildVisionModel,
  mockCreateResponseInputTokens,
  mockDeleteResponse,
  mockGetResponse,
  mockGetResponseInputItems,
  mockResponses,
} from './helpers'
import {
  buildModelWithEndpoints,
  cacheModels,
  createApp,
  getJson,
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
  const post = (body: Record<string, unknown> = {}, headers?: Record<string, string>) => postJson(createApp(), '/v1/responses', {
    model: modelId,
    input: [{ type: 'message', role: 'user', content: 'hello' }],
    ...body,
  }, headers)
  return { calls, post }
}

const COMPACTION_INPUT = [
  { type: 'message', role: 'user', content: 'before' },
  { type: 'compaction', id: 'cmp_1', encrypted_content: 'enc_1' },
  { type: 'message', role: 'user', content: 'after' },
]

describe('responses input sanitization and compaction', () => {
  test.each([
    { name: 'does not auto-inject context_management by default', enabled: false, expected: undefined },
    { name: 'auto-injects context_management only when explicitly enabled', enabled: true, expected: [{ type: 'compaction', compact_threshold: 108000 }] },
  ])('/v1/responses $name', async ({ enabled, expected }) => {
    const config = getCachedConfig()
    config.responsesApiAutoContextManagement = enabled
    config.responsesApiContextManagementModels = ['gpt-4.1']
    const { calls, post } = setupResponses('gpt-4.1', (m) => {
      m.capabilities.family = 'gpt'
      m.capabilities.limits.max_prompt_tokens = 120000
    })

    const response = await post()
    expect(response.status).toBe(200)
    expect(calls[0]?.payload.context_management).toEqual(expected ? expected.map(item => ({ ...item })) : undefined)
  })

  test.each([
    { name: 'does not compact input by latest compaction by default', enabled: false, expected: COMPACTION_INPUT },
    { name: 'compacts input by latest compaction only when explicitly enabled', enabled: true, expected: COMPACTION_INPUT.slice(1) },
  ])('/v1/responses $name', async ({ enabled, expected }) => {
    if (enabled)
      getCachedConfig().responsesApiAutoCompactInput = true
    const { calls, post } = setupResponses()

    const response = await post({ input: COMPACTION_INPUT })
    expect(response.status).toBe(200)
    expect(calls[0]?.payload.input).toEqual(expected)
  })

  test('/v1/responses rejects external image URLs explicitly', async () => {
    const calls: Array<CapturedResponsesCall> = []
    cacheModels(buildVisionModel('gpt-5', { supported_endpoints: ['/responses'] }))
    CopilotClient.prototype.createResponses = mockResponses(buildResponsesResult({ id: 'resp_unused', model: 'gpt-5', status: 'completed', usage: null }), calls)

    const response = await postJson(createApp(), '/v1/responses', {
      model: 'gpt-5',
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'describe this image' },
          { type: 'input_image', image_url: 'https://example.com/image.png', detail: 'low' },
        ],
      }],
    })
    const json = await response.json() as { error?: { code?: string, param?: string } }

    expect(response.status).toBe(400)
    expect(json.error?.code).toBe('unsupported_input_image_remote_url')
    expect(json.error?.param).toBe('input')
    expect(calls).toHaveLength(0)
  })

  test('/v1/responses validates payload shape before mutation', async () => {
    cacheModels(buildModelWithEndpoints('gpt-4.1', ['/responses']))
    const response = await postJson(createApp(), '/v1/responses', {
      model: '',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    })
    expect(response.status).toBe(400)
  })

  test.each([
    { name: 'forces store=false on all upstream requests', extra: { store: true } },
    { name: 'forces store=false even when client omits it', extra: {} },
  ])('/v1/responses $name', async ({ extra }) => {
    const { calls, post } = setupResponses()
    const response = await post(extra)
    expect(response.status).toBe(200)
    expect(calls[0]?.payload.store).toBe(false)
  })

  test.each([
    {
      name: 'strips item_reference items from input',
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'item_reference', id: 'msg_fake_ref_001' },
        { type: 'item_reference', id: 'msg_fake_ref_002' },
        { type: 'message', role: 'user', content: 'follow up' },
      ],
      expected: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'message', role: 'user', content: 'follow up' },
      ],
    },
    {
      name: 'strips orphaned function_call_output items from input',
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'function_call', call_id: 'call_1', name: 'test', arguments: '{}', status: 'completed' },
        { type: 'function_call_output', call_id: 'call_1', output: 'result 1' },
        { type: 'function_call_output', call_id: 'call_orphan', output: 'orphan result' },
        { type: 'message', role: 'user', content: 'continue' },
      ],
      expected: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'function_call', call_id: 'call_1', name: 'test', arguments: '{}', status: 'completed' },
        { type: 'function_call_output', call_id: 'call_1', output: 'result 1' },
        { type: 'message', role: 'user', content: 'continue' },
      ],
    },
    {
      name: 'forwards function_call_output items without a call_id',
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'function_call_output', id: 'fco_codex_app_1', name: 'send_message_to_thread', namespace: 'codex_app', output: 'sent' },
      ],
      expected: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'function_call_output', id: 'fco_codex_app_1', name: 'send_message_to_thread', namespace: 'codex_app', output: 'sent' },
      ],
    },
    {
      name: 'strips both item_reference and orphaned function_call_output together',
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'item_reference', id: 'msg_ref_1' },
        { type: 'function_call_output', call_id: 'call_gone', output: 'stale' },
        { type: 'message', role: 'user', content: 'continue' },
      ],
      expected: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'message', role: 'user', content: 'continue' },
      ],
    },
    {
      name: 'strips phase field from input message items',
      input: [
        { type: 'message', role: 'user', content: 'hello', phase: 'commentary' },
        { type: 'message', role: 'assistant', content: 'hi', phase: 'final_answer' },
        { type: 'message', role: 'user', content: 'follow up' },
      ],
      expected: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'message', role: 'assistant', content: 'hi' },
        { type: 'message', role: 'user', content: 'follow up' },
      ],
    },
    {
      name: 'preserves input when no stripping is needed',
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'function_call', call_id: 'call_1', name: 'test', arguments: '{}', status: 'completed' },
        { type: 'function_call_output', call_id: 'call_1', output: 'result' },
        { type: 'message', role: 'user', content: 'next' },
      ],
      expected: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'function_call', call_id: 'call_1', name: 'test', arguments: '{}', status: 'completed' },
        { type: 'function_call_output', call_id: 'call_1', output: 'result' },
        { type: 'message', role: 'user', content: 'next' },
      ],
    },
    {
      name: 'accepts image content in function call output',
      input: [
        { type: 'function_call', call_id: 'call_1', name: 'view_image', arguments: '{}', status: 'completed' },
        { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_image', detail: 'original' }] },
      ],
      expected: [
        { type: 'function_call', call_id: 'call_1', name: 'view_image', arguments: '{}', status: 'completed' },
        { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_image', detail: 'original' }] },
      ],
    },
  ])('/v1/responses $name', async ({ input, expected }) => {
    const { calls, post } = setupResponses()
    const response = await post({ input })

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.input as unknown).toEqual(expected)
    for (const item of calls[0]!.payload.input as Array<Record<string, unknown>>)
      expect(item).not.toHaveProperty('phase')
  })

  test('/v1/responses surfaces upstream 400 errors without requiring payload dumps', async () => {
    cacheModels(buildModelWithEndpoints('gpt-4.1', ['/responses']))
    CopilotClient.prototype.createResponses = (() => {
      throw new HTTPError(400, { error: { message: 'Invalid request', type: 'invalid_request_error' } })
    }) as typeof CopilotClient.prototype.createResponses

    const response = await postJson(createApp(), '/v1/responses', {
      model: 'gpt-4.1',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    })

    expect(response.status).toBe(400)
    expect((await response.json() as { error?: { message?: string } }).error?.message).toBe('Invalid request')
  })

  test('/v1/responses consumes subagent markers and forwards root session context', async () => {
    const { calls, post } = setupResponses()
    const marker = '<system-reminder>\nSubagentStart hook additional context: __SUBAGENT_MARKER__{"session_id":"subagent-session-1","agent_id":"subagent-session-1","agent_type":"opencode-subagent"}\n</system-reminder>'

    const response = await post({
      input: [{ type: 'message', role: 'user', content: `${marker}\nhello` }],
    }, { 'x-session-id': 'root-session-1' })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options?.initiator).toBe('agent')
    expect(calls[0]?.options?.requestContext).toMatchObject({
      interactionType: 'conversation-subagent',
      agentTaskId: 'subagent-session-1',
      clientSessionId: 'root-session-1',
    })
    expect(calls[0]?.payload.input).toEqual([{ type: 'message', role: 'user', content: 'hello' }])
  })

  test('/v1/responses supports retrieve/input_items/delete/input_tokens operations', async () => {
    const app = createApp()
    const inputItemsCalls: Array<CapturedGetResponseInputItemsCall> = []
    const inputTokensCalls: Array<CapturedCreateResponseInputTokensCall> = []
    const getCalls: Array<CapturedGetResponseCall> = []
    const deleteCalls: Array<CapturedDeleteResponseCall> = []

    CopilotClient.prototype.getResponseInputItems = mockGetResponseInputItems({
      object: 'list',
      data: [{ type: 'message', role: 'user', content: 'hello' }],
      has_more: false,
    }, inputItemsCalls)
    CopilotClient.prototype.createResponseInputTokens = mockCreateResponseInputTokens({
      object: 'response.input_tokens',
      input_tokens: 12,
    }, inputTokensCalls)
    CopilotClient.prototype.getResponse = mockGetResponse(
      buildResponsesResult({ id: 'resp_123', status: 'completed', model: 'gpt-5', usage: null }) as unknown as Record<string, unknown>,
      getCalls,
    )
    CopilotClient.prototype.deleteResponse = mockDeleteResponse({
      id: 'resp_123',
      object: 'response.deleted',
      deleted: true,
    }, deleteCalls)

    expect((await getJson(app, '/v1/responses/resp_123/input_items?limit=2&order=desc&include=reasoning.encrypted_content,file_search_call.results')).status).toBe(200)
    expect(inputItemsCalls[0]).toEqual({
      responseId: 'resp_123',
      params: { include: ['reasoning.encrypted_content', 'file_search_call.results'], limit: 2, order: 'desc', after: undefined },
    })

    expect((await getJson(app, '/v1/responses/resp_123?include=reasoning.encrypted_content&include_obfuscation=true&starting_after=3&stream=false')).status).toBe(200)
    expect(getCalls[0]).toEqual({
      responseId: 'resp_123',
      params: { include: ['reasoning.encrypted_content'], include_obfuscation: true, starting_after: 3, stream: false },
    })

    expect((await postJson(app, '/v1/responses/input_tokens', {
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      store: true,
    })).status).toBe(200)
    expect(inputTokensCalls[0]?.payload).toMatchObject({ input: [{ type: 'message', role: 'user', content: 'hello' }], store: false })

    expect((await app.handle(new Request('http://localhost/v1/responses/resp_123', { method: 'DELETE' }))).status).toBe(200)
    expect(deleteCalls[0]).toEqual({ responseId: 'resp_123' })
  })

  test('/v1/responses resource validation rejects invalid query parameters', async () => {
    const app = createApp()
    for (const url of [
      '/v1/responses/resp_123/input_items?limit=0',
      '/v1/responses/resp_123/input_items?order=sideways',
      '/v1/responses/resp_123?starting_after=-1',
      '/v1/responses/resp_123?stream=maybe',
    ]) {
      expect((await getJson(app, url)).status).toBe(400)
    }
  })
})

describe('responses failed payload dumps', () => {
  const dumpPayload: ResponsesPayload = {
    model: 'gpt-4.1',
    input: [{ type: 'message', role: 'user', content: 'secret prompt' }],
  }

  async function runDumpCase(dumpEnabled: boolean, error: HTTPError, expectedCount: number) {
    const previousAppDir = PATHS.APP_DIR
    const previousDump = runtimeStore.dumpFailedPayloads
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-responses-dump-'))
    const dumpDir = path.join(tempDir, 'dumps')
    PATHS.APP_DIR = tempDir
    runtimeStore.dumpFailedPayloads = dumpEnabled
    try {
      const client = {
        createResponses() {
          throw error
        },
      } as unknown as CopilotClient
      const strategy = createResponsesPassthroughStrategy(client, dumpPayload, {
        vision: false,
        initiator: 'user',
        requestContext: {},
        signal: new AbortController().signal,
      })
      await expect(strategy.execute()).rejects.toBe(error)

      let dumps: Array<string> = []
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          dumps = await fs.readdir(dumpDir)
        }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
            throw err
          dumps = []
        }
        if (dumps.length === expectedCount)
          break
        await Bun.sleep(25)
      }
      const firstBody = dumps[0]
        ? JSON.parse(await fs.readFile(path.join(dumpDir, dumps[0]), 'utf8')) as { error: { status: number, message: string }, payload: ResponsesPayload }
        : undefined
      return { dumps, firstBody }
    }
    finally {
      PATHS.APP_DIR = previousAppDir
      runtimeStore.dumpFailedPayloads = previousDump
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  }

  test('does not dump upstream 400 payloads by default', async () => {
    const { dumps } = await runDumpCase(false, new HTTPError(400, { error: { message: 'Invalid request', type: 'invalid_request_error' } }), 0)
    expect(dumps).toEqual([])
  })

  test('dumps upstream 400 payloads when explicitly enabled', async () => {
    const { dumps, firstBody } = await runDumpCase(true, new HTTPError(400, { error: { message: 'Invalid request', type: 'invalid_request_error' } }), 1)
    expect(dumps).toHaveLength(1)
    expect(dumps[0]?.startsWith('400-')).toBe(true)
    expect(firstBody?.error).toEqual({ status: 400, message: 'Invalid request' })
    expect(firstBody?.payload).toEqual(dumpPayload)
  })

  test('does not dump non-400 upstream errors even when enabled', async () => {
    const { dumps } = await runDumpCase(true, new HTTPError(429, { error: { message: 'Rate limited', type: 'rate_limit_error' } }), 0)
    expect(dumps).toEqual([])
  })
})
