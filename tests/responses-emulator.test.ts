import type { CapturedResponsesCall } from './helpers'
import type { ResponsesResult, ResponseStreamEvent } from '~/types'

import { describe, expect, setSystemTime, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { TerminalUpstreamRecoveryError } from '~/clients/upstream-queue'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import { prepareEmulatorRequest } from '~/routes/responses/emulator'
import { responsesEmulatorState } from '~/state'
import { createResponsesEmulatorState } from '~/state/responses-emulator-state'
import { buildResponsesResult, mockEmulatorCreateResponses, parseSse } from './helpers'
import {
  buildCompletedResponse,
  buildModelWithEndpoints,
  cacheModels,
  createApp,
  getJson,
  postJson,
  useRouteTestHarness,
} from './helpers/route-harness'

useRouteTestHarness()

function setupEmulator(ttlSeconds = 4 * 60 * 60, extraModels: Array<string> = []) {
  const config = getCachedConfig()
  config.responsesOfficialEmulator = true
  config.responsesOfficialEmulatorTtlSeconds = ttlSeconds
  const reject = (method: string) => {
    throw new Error(`Unexpected upstream ${method} call while responsesOfficialEmulator is enabled`)
  }
  CopilotClient.prototype.getResponse = (() => reject('getResponse')) as typeof CopilotClient.prototype.getResponse
  CopilotClient.prototype.getResponseInputItems = (() => reject('getResponseInputItems')) as typeof CopilotClient.prototype.getResponseInputItems
  CopilotClient.prototype.createResponseInputTokens = (() => reject('createResponseInputTokens')) as typeof CopilotClient.prototype.createResponseInputTokens
  CopilotClient.prototype.deleteResponse = (() => reject('deleteResponse')) as typeof CopilotClient.prototype.deleteResponse
  cacheModels(
    buildModelWithEndpoints('gpt-5', ['/responses']),
    ...extraModels.map(id => buildModelWithEndpoints(id, ['/responses'])),
  )
  const app = createApp()
  return {
    app,
    post: (body: Record<string, unknown>, path = '/v1/responses') => postJson(app, path, { model: 'gpt-5', ...body }),
    get: (path: string) => getJson(app, path),
    del: (path: string) => app.handle(new Request(`http://localhost${path}`, { method: 'DELETE' })),
  }
}

const sseEvent = (event: ResponseStreamEvent) => ({ event: event.type, data: JSON.stringify(event) })

async function* streamEvents(...events: Array<ResponseStreamEvent>) {
  for (const event of events)
    yield sseEvent(event)
}

describe('responses official emulator', () => {
  test('preserves a response message phase in continuation history', () => {
    responsesEmulatorState.setResponse(buildResponsesResult({
      id: 'resp_phase',
      output: [{ id: 'msg_phase', type: 'message', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'intermediate', annotations: [] }] }],
    }))
    responsesEmulatorState.setInputItems('resp_phase', [{ type: 'message', role: 'user', content: 'hello' }])

    const prepared = prepareEmulatorRequest({ model: 'gpt-5', previous_response_id: 'resp_phase', input: 'continue' })
    expect(prepared.upstreamPayload.input).toEqual([
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'message', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'intermediate' }] },
      { type: 'message', role: 'user', content: 'continue' },
    ])
  })

  test('/v1/responses official emulator persists create, retrieve, and input_items state', async () => {
    const { post, get } = setupEmulator()
    const calls: Array<CapturedResponsesCall> = []
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([buildCompletedResponse('gpt-5', 'world', { id: 'resp_emu_1' })], calls)

    const createRes = await post({ input: [{ type: 'message', role: 'user', content: 'hello' }] })
    const created = await createRes.json() as ResponsesResult

    expect(createRes.status).toBe(200)
    expect(created).toMatchObject({ id: 'resp_emu_1', object: 'response', model: 'gpt-5', previous_response_id: null, store: true })
    expect(created.conversation).toBeTruthy()
    expect(calls[0]?.payload.input).toEqual([{ type: 'message', role: 'user', content: 'hello' }])
    expect(calls[0]?.payload.previous_response_id).toBeUndefined()
    expect(calls[0]?.payload.conversation).toBeUndefined()

    const retrieved = await (await get('/v1/responses/resp_emu_1')).json() as ResponsesResult
    expect(retrieved.id).toBe('resp_emu_1')
    expect(retrieved.conversation).toEqual(created.conversation)

    const itemsRes = await get('/v1/responses/resp_emu_1/input_items?limit=10&order=asc')
    expect(itemsRes.status).toBe(200)
    expect(await itemsRes.json()).toEqual({
      object: 'list',
      data: [{ type: 'message', role: 'user', content: 'hello' }],
      first_id: null,
      last_id: null,
      has_more: false,
    })
  })

  test('/v1/responses official emulator persists filtered input items sent upstream', async () => {
    const { post, get } = setupEmulator()
    const calls: Array<CapturedResponsesCall> = []
    const expectedInput = [{ type: 'message', role: 'user', content: 'hello' }]
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([buildResponsesResult({ id: 'resp_emu_filtered', model: 'gpt-5', status: 'completed', output_text: 'ok', usage: null })], calls)

    const res = await post({ input: [{ type: 'item_reference', id: 'item_unresolvable' }, ...expectedInput] })
    expect(res.status).toBe(200)
    expect(calls[0]?.payload.input).toEqual(expectedInput)
    expect((await (await get('/v1/responses/resp_emu_filtered/input_items')).json() as { data?: unknown }).data).toEqual(expectedInput)
  })

  test('/v1/responses official emulator persists compacted input items from streamed requests', async () => {
    const { post, get } = setupEmulator()
    getCachedConfig().responsesApiAutoCompactInput = true
    const calls: Array<CapturedResponsesCall> = []
    const expectedInput = [
      { type: 'compaction', id: 'cmp_latest', encrypted_content: 'enc_latest' },
      { type: 'message', role: 'user', content: 'after' },
    ]
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([
      streamEvents({ type: 'response.completed', sequence_number: 1, response: buildResponsesResult({ id: 'resp_emu_compacted', model: 'gpt-5', status: 'completed', output_text: 'ok', usage: null }) }),
    ], calls)

    const res = await post({ stream: true, input: [{ type: 'message', role: 'user', content: 'before' }, ...expectedInput] })
    await res.text()
    expect(res.status).toBe(200)
    expect(calls[0]?.payload.input).toEqual(expectedInput)
    expect((await (await get('/v1/responses/resp_emu_compacted/input_items')).json() as { data?: unknown }).data).toEqual(expectedInput)
  })

  test('/v1/responses official emulator persists the successful overload fallback attempt input', async () => {
    const { post, get } = setupEmulator(4 * 60 * 60, ['source', 'target'])
    Object.assign(getCachedConfig(), {
      overloadFallbacks: { source: 'target' },
      responsesApiParameterFilters: [{ models: ['target'], params: ['input'] }],
    })
    const calls: Array<CapturedResponsesCall> = []
    CopilotClient.prototype.createResponses = (async (payload, options) => {
      calls.push({ payload, options })
      if (calls.length === 1) {
        throw new TerminalUpstreamRecoveryError(
          new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } }),
          { requestId: 'responses-emulator-fallback', retryCount: 1, sourceModel: 'source' },
        )
      }
      return buildResponsesResult({ id: 'resp_emu_fallback', model: 'target', status: 'completed', output_text: 'ok', usage: null })
    }) as typeof CopilotClient.prototype.createResponses

    expect((await post({ model: 'source', input: [{ type: 'message', role: 'user', content: 'hello' }] })).status).toBe(200)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.payload.input).toEqual([{ type: 'message', role: 'user', content: 'hello' }])
    expect(calls[1]?.payload.input).toBeUndefined()
    expect((await (await get('/v1/responses/resp_emu_fallback/input_items')).json() as { data?: unknown }).data).toEqual([])
  })

  test('/v1/responses official emulator returns decorated create results even when store=false', async () => {
    const { post, get } = setupEmulator()
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([buildResponsesResult({ id: 'resp_emu_nostore', model: 'gpt-5', status: 'completed', output_text: 'ok', usage: null })], [])

    const res = await post({ store: false, input: [{ type: 'message', role: 'user', content: 'ephemeral' }] })
    const created = await res.json() as ResponsesResult
    expect(res.status).toBe(200)
    expect(created).toMatchObject({ id: 'resp_emu_nostore', previous_response_id: null, store: false })
    expect(created.conversation).toBeTruthy()
    expect((await get('/v1/responses/resp_emu_nostore')).status).toBe(404)
    expect((await get('/v1/responses/resp_emu_nostore/input_items')).status).toBe(404)
  })

  test('/v1/responses official emulator decorates from the original payload and persists exactly once (non-stream)', async () => {
    const { post, get } = setupEmulator()
    const calls: Array<CapturedResponsesCall> = []
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([buildResponsesResult({ id: 'resp_emu_once', model: 'gpt-5', status: 'completed', output_text: 'pinned', usage: null })], calls)

    const originalSet = responsesEmulatorState.setResponse.bind(responsesEmulatorState)
    let setCount = 0
    responsesEmulatorState.setResponse = ((r: ResponsesResult) => {
      setCount++
      return originalSet(r)
    }) as typeof responsesEmulatorState.setResponse

    try {
      const res = await post({ input: [{ type: 'message', role: 'user', content: 'hello' }] })
      const created = await res.json() as ResponsesResult
      expect(res.status).toBe(200)
      expect(created).toMatchObject({ id: 'resp_emu_once', previous_response_id: null, store: true })
      expect(created.conversation).toBeTruthy()
      expect(calls[0]?.payload.store).toBe(false)
      expect(setCount).toBe(1)
      expect((await get('/v1/responses/resp_emu_once')).status).toBe(200)
      expect(setCount).toBe(1)
    }
    finally {
      responsesEmulatorState.setResponse = originalSet
    }
  })

  test('/v1/responses official emulator persists streamed terminal responses for later retrieval', async () => {
    const { post, get } = setupEmulator()
    const calls: Array<CapturedResponsesCall> = []
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([
      streamEvents(
        { type: 'response.created', sequence_number: 1, response: buildResponsesResult({ id: 'resp_stream_1', model: 'gpt-5', status: 'in_progress' }) },
        { type: 'response.completed', sequence_number: 2, response: buildCompletedResponse('gpt-5', 'streamed', { id: 'resp_stream_1', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }) },
      ),
    ], calls)

    const res = await post({ stream: true, input: [{ type: 'message', role: 'user', content: 'hello' }] })
    const events = parseSse(await res.text())
    const createdPayload = JSON.parse(events.find(e => e.event === 'response.created')!.data!) as Extract<ResponseStreamEvent, { type: 'response.created' }>
    const completedPayload = JSON.parse(events.find(e => e.event === 'response.completed')!.data!) as Extract<ResponseStreamEvent, { type: 'response.completed' }>

    expect(res.status).toBe(200)
    expect(createdPayload.response.conversation).toBeTruthy()
    expect(createdPayload.response.conversation).toEqual(completedPayload.response.conversation)
    expect(completedPayload.response.store).toBe(true)

    const retrieved = await (await get('/v1/responses/resp_stream_1')).json() as ResponsesResult
    expect(retrieved).toMatchObject({ id: 'resp_stream_1', output_text: 'streamed', status: 'completed', conversation: createdPayload.response.conversation })
    expect(calls).toHaveLength(1)
  })

  test('/v1/responses official emulator allows continuing from the conversation emitted in streamed created events', async () => {
    const { post } = setupEmulator()
    const calls: Array<CapturedResponsesCall> = []
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([
      streamEvents(
        { type: 'response.created', sequence_number: 0, response: buildResponsesResult({ id: 'resp_stream_continue_1', model: 'gpt-5', status: 'in_progress', usage: null }) },
        { type: 'response.completed', sequence_number: 1, response: buildCompletedResponse('gpt-5', 'streamed first', { id: 'resp_stream_continue_1' }) },
      ),
      buildResponsesResult({ id: 'resp_stream_continue_2', model: 'gpt-5', status: 'completed', output_text: 'streamed second', usage: null }),
    ], calls)

    const firstEvents = parseSse(await (await post({ stream: true, input: [{ type: 'message', role: 'user', content: 'hello' }] })).text())
    const conversation = (JSON.parse(firstEvents.find(e => e.event === 'response.created')!.data!) as Extract<ResponseStreamEvent, { type: 'response.created' }>).response.conversation
    expect(conversation).toBeTruthy()

    const secondRes = await post({ conversation, input: [{ type: 'message', role: 'user', content: 'follow up' }] })
    expect(secondRes.status).toBe(200)
    expect((await secondRes.json() as ResponsesResult).conversation).toEqual(conversation)
    expect(calls[1]?.payload.input).toEqual([
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'streamed first' }] },
      { type: 'message', role: 'user', content: 'follow up' },
    ])
  })

  test.each([
    { name: 'continues from previous_response_id', mode: 'previous_response_id' as const, replyText: 'hello back', firstPrompt: 'hello', secondPrompt: 'follow up', expectedPrevId: 'resp_emu_1' },
    { name: 'continues from conversation head when conversation is provided', mode: 'conversation' as const, replyText: 'first reply', firstPrompt: 'turn one', secondPrompt: 'turn two', expectedPrevId: null },
  ])('/v1/responses official emulator $name', async ({ mode, replyText, firstPrompt, secondPrompt, expectedPrevId }) => {
    const { post, get } = setupEmulator()
    const calls: Array<CapturedResponsesCall> = []
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([
      buildCompletedResponse('gpt-5', replyText, { id: 'resp_emu_1' }),
      buildResponsesResult({ id: 'resp_emu_2', model: 'gpt-5', status: 'completed', output_text: 'done', usage: null }),
    ], calls)

    const first = await (await post({ input: [{ type: 'message', role: 'user', content: firstPrompt }] })).json() as ResponsesResult
    const secondRes = await post({
      ...(mode === 'previous_response_id' ? { previous_response_id: first.id } : { conversation: first.conversation }),
      input: [{ type: 'message', role: 'user', content: secondPrompt }],
    })
    const second = await secondRes.json() as ResponsesResult
    const expectedHistory = [
      { type: 'message', role: 'user', content: firstPrompt },
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: replyText }] },
      { type: 'message', role: 'user', content: secondPrompt },
    ]

    expect(secondRes.status).toBe(200)
    expect(second.previous_response_id).toBe(expectedPrevId)
    expect(second.conversation).toEqual(first.conversation)
    expect(calls[1]?.payload.previous_response_id).toBeUndefined()
    expect(calls[1]?.payload.input).toEqual(expectedHistory)
    if (mode === 'previous_response_id')
      expect((await (await get('/v1/responses/resp_emu_2/input_items?order=asc')).json() as { data?: unknown }).data).toEqual(expectedHistory)
  })

  test.each([
    { name: 'rejects unknown previous_response_id before any upstream call', body: { previous_response_id: 'resp_missing', input: [{ type: 'message', role: 'user', content: 'follow up' }] } },
    { name: 'rejects background mode explicitly', body: { background: true, input: [{ type: 'message', role: 'user', content: 'hello' }] } },
  ])('/v1/responses official emulator $name', async ({ body }) => {
    const { post } = setupEmulator()
    const calls: Array<CapturedResponsesCall> = []
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([], calls)

    expect((await post(body)).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test('/v1/responses official emulator delete semantics remove stored state', async () => {
    const { post, get, del } = setupEmulator()
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([buildResponsesResult({ id: 'resp_emu_1', model: 'gpt-5', status: 'completed', usage: null })], [])
    const created = await (await post({ input: [{ type: 'message', role: 'user', content: 'hello' }] })).json() as ResponsesResult

    const delRes = await del(`/v1/responses/${created.id}`)
    expect(delRes.status).toBe(200)
    expect(await delRes.json()).toEqual({ id: created.id, object: 'response.deleted', deleted: true })
    expect((await get(`/v1/responses/${created.id}`)).status).toBe(404)
    expect((await get(`/v1/responses/${created.id}/input_items`)).status).toBe(404)
  })

  test('/v1/responses official emulator expires responses after the configured 4h TTL', async () => {
    const { post, get } = setupEmulator(4 * 60 * 60)
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([buildResponsesResult({ id: 'resp_emu_1', model: 'gpt-5', status: 'completed', usage: null })], [])

    const baseTime = new Date('2026-04-02T00:00:00.000Z')
    setSystemTime(baseTime)
    const created = await (await post({ input: [{ type: 'message', role: 'user', content: 'hello' }] })).json() as ResponsesResult
    expect((await get(`/v1/responses/${created.id}`)).status).toBe(200)

    setSystemTime(new Date(baseTime.getTime() + (4 * 60 * 60 * 1000) + 1))
    expect((await get(`/v1/responses/${created.id}`)).status).toBe(404)
    expect((await get(`/v1/responses/${created.id}/input_items`)).status).toBe(404)
  })

  test('/v1/responses official emulator paginates input_items after sorting for descending queries', async () => {
    const { get } = setupEmulator()
    responsesEmulatorState.setResponse(buildResponsesResult({ id: 'resp_desc_page', model: 'gpt-5', conversation: { id: 'conv_desc_page' } }))
    responsesEmulatorState.setInputItems('resp_desc_page', [1, 2, 3, 4].map(n => ({ id: `item_${n}`, type: 'compaction' as const, encrypted_content: `enc_${n}` })))

    const res = await get('/v1/responses/resp_desc_page/input_items?order=desc&after=item_3&limit=2')
    const payload = await res.json() as { data: Array<{ id: string }>, first_id: string | null, last_id: string | null, has_more: boolean }
    expect(res.status).toBe(200)
    expect(payload.data.map(i => i.id)).toEqual(['item_2', 'item_1'])
    expect(payload).toMatchObject({ first_id: 'item_2', last_id: 'item_1', has_more: false })
  })

  test('/v1/responses/input_tokens official emulator estimates tokens from continued history', async () => {
    const { post } = setupEmulator()
    CopilotClient.prototype.createResponses = mockEmulatorCreateResponses([buildCompletedResponse('gpt-5', 'assistant context', { id: 'resp_emu_1' })], [])

    const first = await (await post({ input: [{ type: 'message', role: 'user', content: 'hello' }] })).json() as ResponsesResult
    const tokenRes = await post({ previous_response_id: first.id, input: [{ type: 'message', role: 'user', content: 'follow up' }] }, '/v1/responses/input_tokens')
    const tokens = await tokenRes.json() as { object?: string, input_tokens?: number }

    expect(tokenRes.status).toBe(200)
    expect(tokens.object).toBe('response.input_tokens')
    expect(tokens.input_tokens).toBeGreaterThan(0)
  })
})

describe('responses emulator state', () => {
  test('clones stored responses and input items on read and write', () => {
    const state = createResponsesEmulatorState()
    state.setResponse(buildResponsesResult({ id: 'resp_1', conversation: { id: 'conv_1' } }))
    state.setInputItems('resp_1', [{ type: 'message', role: 'user', content: 'hello' }])

    const storedResponse = state.getResponse('resp_1')!
    const storedInputItems = state.getInputItems('resp_1')!
    storedResponse.output_text = 'mutated'
    storedInputItems[0] = { type: 'message', role: 'user', content: 'changed' }

    expect(state.getResponse('resp_1')?.output_text).toBe('')
    expect(state.getInputItems('resp_1')).toEqual([{ type: 'message', role: 'user', content: 'hello' }])
  })

  test('tracks conversation heads and clears them when the head response is deleted', () => {
    const state = createResponsesEmulatorState()
    state.setResponse(buildResponsesResult({ id: 'resp_1', conversation: { id: 'conv_1' } }))
    state.setResponse(buildResponsesResult({ id: 'resp_2', conversation: { id: 'conv_1' } }))
    expect(state.getConversation('conv_1')).toEqual({ id: 'conv_1' })
    expect(state.getConversationHead('conv_1')).toBe('resp_2')

    state.deleteResponse('resp_2')
    expect(state.getConversationHead('conv_1')).toBeUndefined()
    expect(state.getConversation('conv_1')).toEqual({ id: 'conv_1' })
  })

  test('expires deletion flags and stored entries after ttl elapses', () => {
    const state = createResponsesEmulatorState()
    const baseTime = new Date('2026-04-02T00:00:00.000Z')
    setSystemTime(baseTime)
    state.setResponse(buildResponsesResult({ id: 'resp_1', conversation: { id: 'conv_1' } }), { ttlSeconds: 1 })
    state.setInputItems('resp_1', [{ type: 'message', role: 'user', content: 'hello' }], { ttlSeconds: 1 })
    state.deleteResponse('resp_1', { ttlSeconds: 1 })

    expect(state.getResponse('resp_1')).toBeUndefined()
    expect(state.getInputItems('resp_1')).toBeUndefined()
    expect(state.getDeletionFlag('response', 'resp_1')).toBeDefined()
    expect(state.getDeletionFlag('input_items', 'resp_1')).toBeDefined()

    setSystemTime(new Date(baseTime.getTime() + 1500))
    state.pruneExpired()
    expect(state.getDeletionFlag('response', 'resp_1')).toBeUndefined()
    expect(state.getDeletionFlag('input_items', 'resp_1')).toBeUndefined()
    expect(state.snapshot()).toEqual({ responses: 0, conversations: 0, conversationHeads: 0, inputItems: 0, deletions: 0 })
  })

  test('enforces memory cap across multi-entry setResponse writes', () => {
    const state = createResponsesEmulatorState({ maxTotalEntries: 10 })
    for (let i = 0; i < 20; i++)
      state.setResponse(buildResponsesResult({ id: `resp_${i}`, conversation: { id: `conv_${i}` } }))
    expect(state.totalEntries()).toBeLessThanOrEqual(10)
  })

  test('enforces memory cap when deletion flags are added', () => {
    const state = createResponsesEmulatorState({ maxTotalEntries: 10 })
    for (let i = 0; i < 5; i++)
      state.setResponse(buildResponsesResult({ id: `resp_${i}`, conversation: { id: `conv_${i}` } }))
    for (let i = 0; i < 20; i++)
      state.deleteResponse(`resp_del_${i}`)
    expect(state.totalEntries()).toBeLessThanOrEqual(10)
  })

  test('skips cap enforcement for key updates that do not grow entry count', () => {
    const state = createResponsesEmulatorState({ maxTotalEntries: 6 })
    for (let i = 0; i < 2; i++)
      state.setResponse(buildResponsesResult({ id: `resp_${i}`, conversation: { id: `conv_${i}` } }))
    const beforeUpdate = state.totalEntries()
    state.setResponse(buildResponsesResult({ id: 'resp_0', conversation: { id: 'conv_0' } }))
    expect(state.totalEntries()).toBe(beforeUpdate)
  })

  test('keeps separate instances isolated and clearable', () => {
    const first = createResponsesEmulatorState()
    const second = createResponsesEmulatorState()
    first.setResponse(buildResponsesResult({ id: 'resp_1', conversation: { id: 'conv_1' } }))
    second.setResponse(buildResponsesResult({ id: 'resp_2', conversation: { id: 'conv_2' } }))

    expect(first.getResponse('resp_2')).toBeUndefined()
    expect(second.getResponse('resp_1')).toBeUndefined()
    expect(first.snapshot().responses).toBe(1)

    first.clear()
    expect(first.snapshot()).toEqual({ responses: 0, conversations: 0, conversationHeads: 0, inputItems: 0, deletions: 0 })
  })
})
