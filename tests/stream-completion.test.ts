import type { StateSnapshot } from './helpers'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'

import { listenRuntimeServer } from '~/lib/server-runtime'
import { createServer } from '~/server'
import { modelCache, runtimeStore } from '~/state'
import {
  buildGptModel,
  buildModelsResponse,
  restoreStateSnapshot,
  saveStateSnapshot,
  setupDefaultTestState,
} from './helpers'

let snapshot: StateSnapshot
let createChatCompletions: typeof CopilotClient.prototype.createChatCompletions

beforeEach(() => {
  snapshot = saveStateSnapshot()
  createChatCompletions = CopilotClient.prototype.createChatCompletions
  setupDefaultTestState()
  modelCache.cacheModels(buildModelsResponse(buildGptModel('gpt-5.6-sol', {
    supported_endpoints: ['/chat/completions'],
  })))
  runtimeStore.requests.reset()
})

afterEach(() => {
  CopilotClient.prototype.createChatCompletions = createChatCompletions
  runtimeStore.requests.reset()
  restoreStateSnapshot(snapshot)
})

function chatChunk(): { data: string } {
  return {
    data: JSON.stringify({
      id: 'stream_1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-5.6-sol',
      choices: [{
        index: 0,
        delta: { content: 'hello' },
        finish_reason: null,
        logprobs: null,
      }],
    }),
  }
}

function streamRequest(port: number, signal?: AbortSignal): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
    }),
    ...(signal ? { signal } : {}),
  })
}

interface ByteReader {
  read: () => Promise<{ done: boolean, value?: Uint8Array }>
}

async function readRemaining(reader: ByteReader): Promise<string> {
  const decoder = new TextDecoder()
  let body = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      body += decoder.decode(value, { stream: true })
    }
  }
  catch {
    // A client abort rejects the pending read; the server records the abort.
  }
  return body
}

describe('streamed request completion', () => {
  test('defers completion until the stream ends and keeps mid-stream failures', async () => {
    const firstChunkPulled = Promise.withResolvers<void>()
    const releaseStream = Promise.withResolvers<void>()

    CopilotClient.prototype.createChatCompletions = (() => Promise.resolve((async function* () {
      yield chatChunk()
      firstChunkPulled.resolve()
      await releaseStream.promise
      throw new Error('raw upstream stream secret')
    })())) as typeof CopilotClient.prototype.createChatCompletions

    const listener = await listenRuntimeServer(createServer(), { hostname: '127.0.0.1', port: 0 })
    try {
      const response = await streamRequest(listener.port)
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()

      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain('hello')
      await firstChunkPulled.promise

      // onAfterResponse already fired at TTFB; the store must still hold the
      // request because the stream owns its terminal state.
      const during = runtimeStore.requests.snapshot()
      expect(during.active).toHaveLength(1)
      expect(during.active[0]).toMatchObject({
        endpoint: '/v1/chat/completions',
        state: 'streaming',
      })
      expect(during.recent).toHaveLength(0)
      const serverStartedAt = Date.parse(during.active[0]!.startedAt)
      const releasedAt = Date.now()

      releaseStream.resolve()
      await readRemaining(reader)

      const after = runtimeStore.requests.snapshot()
      expect(after.active).toEqual([])
      expect(after.totals).toMatchObject({ started: 1, failed: 1, completed: 1 })
      expect(after.recent[0]).toMatchObject({
        endpoint: '/v1/chat/completions',
        state: 'failed',
        status: 200,
        errorSummary: 'Unhandled proxy error',
      })
      // The terminal record reflects the whole stream, not TTFB.
      expect(after.recent[0]!.durationMs).toBeGreaterThanOrEqual(releasedAt - serverStartedAt)
      expect(JSON.stringify(after)).not.toContain('raw upstream stream secret')
    }
    finally {
      releaseStream.resolve()
      await listener.close(true)
    }
  })

  test('completes exactly once when the client aborts mid-stream', async () => {
    const firstChunkPulled = Promise.withResolvers<void>()
    const holdOpen = Promise.withResolvers<void>()
    const controller = new AbortController()

    CopilotClient.prototype.createChatCompletions = (() => Promise.resolve((async function* () {
      yield chatChunk()
      firstChunkPulled.resolve()
      await holdOpen.promise
      yield chatChunk()
    })())) as typeof CopilotClient.prototype.createChatCompletions

    const listener = await listenRuntimeServer(createServer(), { hostname: '127.0.0.1', port: 0 })
    try {
      const response = await streamRequest(listener.port, controller.signal)
      const reader = response.body!.getReader()
      await reader.read()
      await firstChunkPulled.promise

      expect(runtimeStore.requests.snapshot().active).toHaveLength(1)
      controller.abort()
      holdOpen.resolve()
      await readRemaining(reader)
      await listener.close(true)

      const after = runtimeStore.requests.snapshot()
      expect(after.active).toEqual([])
      expect(after.recent[0]).toMatchObject({ state: 'aborted' })
      expect(after.totals.started).toBe(1)
    }
    finally {
      holdOpen.resolve()
      await listener.close(true)
    }
  })
})
