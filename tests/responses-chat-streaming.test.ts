import type { CapturedChatCall } from './helpers'
import type { ResponsesResult } from '~/types'

import { Buffer } from 'node:buffer'
import { createConnection } from 'node:net'
import { describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { getCachedConfig } from '~/lib/config'
import { listenRuntimeServer } from '~/lib/server-runtime'
import { createServer } from '~/server'
import { responsesEmulatorState, runtimeStore } from '~/state'
import { mockStreamingResponse } from './helpers'
import {
  bridgeTerminalEvents,
  cacheChatOnlyModel,
  chatStreamChunk,
  decodeBridgeSse,
  enableResponsesBridge,
  postBridge,
  textChatResponse,
  useResponsesBridgeHarness,
} from './helpers/responses-chat-bridge'

useResponsesBridgeHarness()

async function runAbortedSocketStream(requestBody: Record<string, unknown>, onUpstreamAbort: (signal?: AbortSignal) => AsyncGenerator<{ data: string }>) {
  const generatorFinished = Promise.withResolvers<void>()
  CopilotClient.prototype.createChatCompletions = (async (_payload, options) => (async function* () {
    try {
      yield* onUpstreamAbort(options?.signal)
    }
    finally {
      generatorFinished.resolve()
    }
  })()) as typeof CopilotClient.prototype.createChatCompletions

  const listener = await listenRuntimeServer(createServer(), { hostname: '127.0.0.1', port: 0 })
  try {
    const body = JSON.stringify(requestBody)
    let received = ''
    const done = Promise.withResolvers<void>()
    const socket = createConnection({ host: '127.0.0.1', port: listener.port }, () => {
      socket.write([
        'POST /v1/responses HTTP/1.1',
        `Host: 127.0.0.1:${listener.port}`,
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        body,
      ].join('\r\n'))
    })
    socket.on('data', (chunk) => {
      received += chunk.toString()
      if (received.includes('partial')) {
        socket.destroy()
        done.resolve()
      }
    })
    socket.once('error', done.reject)
    await done.promise
    await generatorFinished.promise
    return received
  }
  finally {
    await listener.close(true)
  }
}

describe('Responses Chat bridge streaming contract', () => {
  test('streams text with one completed terminal and no duplicate completion', async () => {
    enableResponsesBridge()
    cacheChatOnlyModel()
    const calls: Array<CapturedChatCall> = []
    CopilotClient.prototype.createChatCompletions = mockStreamingResponse([
      chatStreamChunk('chat-only', { role: 'assistant', content: 'hello' }),
      chatStreamChunk('chat-only', { content: ' world' }),
      chatStreamChunk('chat-only', {}, 'stop', { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }),
      '[DONE]',
    ], calls)

    const response = await postBridge({ model: 'chat-only', stream: true, input: 'hello' })
    const events = decodeBridgeSse(await response.text())
    const terminals = bridgeTerminalEvents(events)
    const completed = terminals.find(p => p.type === 'response.completed')

    expect(response.status).toBe(200)
    expect(calls[0]?.payload.stream).toBe(true)
    expect(calls[0]?.payload.stream_options).toEqual({ include_usage: true })
    expect(events.some(e => e.payload?.type === 'response.created')).toBe(true)
    expect(events.some(e => e.payload?.type === 'response.output_text.delta')).toBe(true)
    expect(terminals).toHaveLength(1)
    expect(completed && completed.type === 'response.completed' ? completed.response.output_text : undefined).toBe('hello world')
  })

  test('emulator persists a completed Chat bridge stream once and replays it through previous_response_id', async () => {
    enableResponsesBridge()
    getCachedConfig().responsesOfficialEmulator = true
    cacheChatOnlyModel()
    const calls: Array<CapturedChatCall> = []
    const originalSetResponse = responsesEmulatorState.setResponse
    let setResponseCount = 0
    let turn = 0
    responsesEmulatorState.setResponse = ((r: ResponsesResult) => {
      setResponseCount++
      return originalSetResponse.call(responsesEmulatorState, r)
    }) as typeof responsesEmulatorState.setResponse
    CopilotClient.prototype.createChatCompletions = (async (payload, options) => {
      calls.push({ payload, options })
      if (turn++ > 0)
        return textChatResponse('chat-only', 'continued', 'chat_stream_2')
      return (async function* () {
        yield { data: JSON.stringify(chatStreamChunk('chat-only', { role: 'assistant', content: 'streamed' })) }
        yield { data: JSON.stringify(chatStreamChunk('chat-only', { content: ' response' })) }
        yield { data: JSON.stringify(chatStreamChunk('chat-only', {}, 'stop', { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })) }
        yield { data: '[DONE]' }
      })()
    }) as typeof CopilotClient.prototype.createChatCompletions

    try {
      const first = await postBridge({ model: 'chat-only', stream: true, input: 'start streamed response' })
      const completed = bridgeTerminalEvents(decodeBridgeSse(await first.text())).find(p => p.type === 'response.completed')
      expect(first.status).toBe(200)
      if (!completed || completed.type !== 'response.completed')
        throw new Error('expected response.completed')
      expect(completed.response.output_text).toBe('streamed response')
      expect(setResponseCount).toBe(1)

      const stored = await createServer().handle(new Request(`http://localhost/v1/responses/${completed.response.id}`))
      const inputItems = await createServer().handle(new Request(`http://localhost/v1/responses/${completed.response.id}/input_items`))
      expect(stored.status).toBe(200)
      expect(await stored.json()).toMatchObject({ id: completed.response.id, output_text: 'streamed response' })
      expect(await inputItems.json()).toMatchObject({ object: 'list', data: [expect.objectContaining({ type: 'message', role: 'user', content: 'start streamed response' })] })

      const second = await postBridge({ model: 'chat-only', previous_response_id: completed.response.id, input: 'follow up' })
      expect(second.status).toBe(200)
      expect((await second.json() as ResponsesResult).output_text).toBe('continued')
      expect(setResponseCount).toBe(2)
      expect(calls[1]?.payload.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
      expect(calls[1]?.payload.messages.at(-1)?.content).toBe('follow up')
    }
    finally {
      responsesEmulatorState.setResponse = originalSetResponse
    }
  })

  test('streams parallel function and custom calls with typed deltas and restored output items', async () => {
    enableResponsesBridge()
    cacheChatOnlyModel()
    CopilotClient.prototype.createChatCompletions = (async (payload) => {
      const fnAlias = payload.tools?.[0]?.function.name ?? ''
      const customAlias = payload.tools?.[1]?.function.name ?? ''
      const fnArgs = '{"city":"Paris"}'
      const customArgs = JSON.stringify({ input: 'freeform' })
      return (async function* () {
        yield {
          data: JSON.stringify(chatStreamChunk('chat-only', {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'up_fn', function: { name: fnAlias, arguments: fnArgs.slice(0, 9) } },
              { index: 1, id: 'up_custom', function: { name: customAlias, arguments: customArgs.slice(0, 10) } },
            ],
          })),
        }
        yield {
          data: JSON.stringify(chatStreamChunk('chat-only', {
            tool_calls: [
              { index: 0, function: { arguments: fnArgs.slice(9) } },
              { index: 1, function: { arguments: customArgs.slice(10) } },
            ],
          })),
        }
        yield { data: JSON.stringify(chatStreamChunk('chat-only', {}, 'tool_calls', { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 })) }
        yield { data: '[DONE]' }
      })()
    }) as typeof CopilotClient.prototype.createChatCompletions

    const response = await postBridge({
      model: 'chat-only',
      stream: true,
      tools: [
        { type: 'function', name: 'lookup', namespace: 'weather', parameters: { type: 'object' } },
        { type: 'custom', name: 'write_note', namespace: 'codex' },
      ],
      input: 'run both',
    })
    const events = decodeBridgeSse(await response.text())
    const payloads = events.flatMap(e => e.payload ? [e.payload] : [])
    const terminals = bridgeTerminalEvents(events)
    const completed = terminals.find(p => p.type === 'response.completed')

    expect(response.status).toBe(200)
    for (const type of ['response.function_call_arguments.delta', 'response.function_call_arguments.done', 'response.custom_tool_call_input.delta', 'response.custom_tool_call_input.done'])
      expect(payloads.some(p => p.type === type)).toBe(true)
    expect(payloads.filter(p => p.type === 'response.output_item.done')).toHaveLength(2)
    expect(terminals).toHaveLength(1)
    expect(completed && completed.type === 'response.completed'
      ? completed.response.output.some(i => i.type === 'custom_tool_call' && i.name === 'write_note' && i.input === 'freeform')
      : false).toBe(true)
  })

  test('maps a length finish to response.incomplete without falsely completing', async () => {
    enableResponsesBridge()
    cacheChatOnlyModel()
    CopilotClient.prototype.createChatCompletions = (async payload => (async function* () {
      yield { data: JSON.stringify(chatStreamChunk('chat-only', { role: 'assistant', tool_calls: [{ index: 0, id: 'up_partial', function: { name: payload.tools?.[0]?.function.name ?? '', arguments: '{"city":' } }] })) }
      yield { data: JSON.stringify(chatStreamChunk('chat-only', {}, 'length')) }
      yield { data: '[DONE]' }
    })()) as typeof CopilotClient.prototype.createChatCompletions

    const response = await postBridge({ model: 'chat-only', stream: true, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }], input: 'truncate this' })
    const terminals = bridgeTerminalEvents(decodeBridgeSse(await response.text()))
    expect(response.status).toBe(200)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('response.incomplete')
  })

  test.each([
    { name: 'turns early EOF without a finish reason into one failed Responses terminal', chunks: [{ data: JSON.stringify(chatStreamChunk('chat-only', { content: 'partial' })) }] },
    { name: 'turns malformed stream JSON into a failed Responses terminal without completion', chunks: [{ data: '{"choices": [' }] },
  ])('$name', async ({ chunks }) => {
    enableResponsesBridge()
    cacheChatOnlyModel()
    CopilotClient.prototype.createChatCompletions = (async () => (async function* () {
      for (const c of chunks) yield c
    })()) as typeof CopilotClient.prototype.createChatCompletions

    const response = await postBridge({ model: 'chat-only', stream: true, input: 'fail' })
    const events = decodeBridgeSse(await response.text())
    const terminals = bridgeTerminalEvents(events)

    expect(response.status).toBe(200)
    expect(events.some(e => e.payload?.type === 'error')).toBe(true)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.type).toBe('response.failed')
  })

  test.each([
    { name: 'client abort stops the Chat bridge stream without fabricating a terminal event', emulator: false, cleanEof: false },
    { name: 'client abort followed by a clean upstream EOF does not fabricate failure or persist a response', emulator: true, cleanEof: true },
  ])('$name', async ({ emulator, cleanEof }) => {
    enableResponsesBridge()
    if (emulator)
      getCachedConfig().responsesOfficialEmulator = true
    cacheChatOnlyModel()
    const cancelled = Promise.withResolvers<void>()

    const received = await runAbortedSocketStream(
      { model: 'chat-only', ...(emulator ? {} : { store: false }), stream: true, input: 'cancel' },
      async function* (signal) {
        yield { data: JSON.stringify(chatStreamChunk('chat-only', { content: 'partial' })) }
        if (!signal?.aborted) {
          const aborted = Promise.withResolvers<void>()
          signal?.addEventListener('abort', () => aborted.resolve(), { once: true })
          await aborted.promise
        }
        cancelled.resolve()
        if (cleanEof) {
          yield { data: '[DONE]' }
          return
        }
        throw signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      },
    )
    await cancelled.promise

    expect(received).not.toContain('response.completed')
    expect(received).not.toContain('response.failed')
    if (emulator)
      expect(responsesEmulatorState.snapshot().responses).toBe(0)
    expect(runtimeStore.requests.snapshot().recent[0]).toMatchObject({ endpoint: '/v1/responses', state: 'aborted' })
  })
})
