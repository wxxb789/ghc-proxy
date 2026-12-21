import type { ExecutionStrategy, SSEOutput } from '~/lib/execution-strategy'

import { afterEach, describe, expect, mock, test } from 'bun:test'
import consola from 'consola'

import {
  LocalModelCooldownError,
  TerminalUpstreamRecoveryError,
  UpstreamRequestQueue,
} from '~/clients/upstream-queue'
import { runStrategy } from '~/lib/execution-strategy'
import { disableIdleTimeout } from '~/lib/request-timeout'
import { createUpstreamSignal, isClientAbortError } from '~/lib/upstream-signal'
import { createCompletionRoutes } from '~/slices/chat-completions/route'
import { createDecisionRoutes } from '~/slices/decisions/route'
import { createMessageRoutes } from '~/slices/messages/route'
import { createSystemOneRoutes } from '~/slices/systemone/route'
import { authStore } from '~/state'
import { requireOp } from '~/targets'
import { createDeterministicQueue, createTestGitHubTarget } from './helpers/upstream-transport'

describe('createUpstreamSignal', () => {
  test('returns a non-aborted signal initially', () => {
    expect(createUpstreamSignal().signal.aborted).toBe(false)
  })

  test('signal aborts after timeout expires', async () => {
    const { signal, cleanup } = createUpstreamSignal(undefined, 50)
    expect(signal.aborted).toBe(false)
    // Integration check against the platform timeout timer.
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(signal.aborted).toBe(true)
    cleanup()
  })

  test('signal aborts when linked clientSignal aborts', async () => {
    const clientController = new AbortController()
    const onClientAbort = mock()
    const { signal, cleanup } = createUpstreamSignal(clientController.signal, 10_000, onClientAbort)

    expect(signal.aborted).toBe(false)
    clientController.abort()
    await Promise.resolve()

    expect(signal.aborted).toBe(true)
    expect(isClientAbortError(signal.reason)).toBe(true)
    expect(onClientAbort).toHaveBeenCalledTimes(1)
    cleanup()
  })

  test('does NOT abort when clientSignal is already aborted', () => {
    const clientController = new AbortController()
    const onClientAbort = mock()
    clientController.abort()

    const { signal, cleanup } = createUpstreamSignal(clientController.signal, 10_000, onClientAbort)
    expect(signal.aborted).toBe(false)
    expect(onClientAbort).not.toHaveBeenCalled()
    cleanup()
  })

  test('cleanup clears the timeout', async () => {
    let aborted = false
    const { signal, cleanup } = createUpstreamSignal(undefined, 100)
    signal.addEventListener('abort', () => {
      aborted = true
    })

    cleanup()
    // Integration check ensuring the cleared real timer does not fire.
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(aborted).toBe(false)
  })
})

describe('runStrategy abort signal behavior', () => {
  function makeAbortingStrategy(signal: AbortSignal): ExecutionStrategy<AsyncIterable<string>, string> {
    const stream = (async function* () {
      if (!signal.aborted) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      throw new DOMException('The operation was aborted.', 'AbortError')
    })()
    return {
      execute: () => Promise.resolve(stream),
      isStream: (_r): _r is AsyncIterable<string> => true,
      translateResult: () => null,
      translateStreamChunk: (chunk: string) => ({ data: chunk, event: 'data' }),
      onStreamDone: () => ({ data: '[DONE]', event: 'done' }),
      onStreamError: (error: unknown) => ({
        data: JSON.stringify({ error: { message: error instanceof DOMException ? 'Upstream timeout' : 'Unknown error', type: 'timeout_error' } }),
        event: 'error',
      }),
    }
  }

  test.each([
    { name: 'emits onStreamError when proxy timeout aborts but client is still connected', clientDisconnects: false },
    { name: 'suppresses onStreamError when client disconnects', clientDisconnects: true },
  ])('$name', async ({ clientDisconnects }) => {
    const proxyController = new AbortController()
    const clientController = new AbortController()
    const observeStreamError = mock()
    const result = await runStrategy(
      makeAbortingStrategy(proxyController.signal),
      { signal: proxyController.signal, clientSignal: clientController.signal, cleanup: () => {} },
      { onStreamError: observeStreamError },
    )
    expect(result.kind).toBe('stream')
    if (result.kind !== 'stream')
      return

    if (clientDisconnects)
      clientController.abort()
    proxyController.abort()

    const outputs: SSEOutput[] = []
    for await (const output of result.generator)
      outputs.push(output)

    const errorOutput = outputs.find(o => o.event === 'error')
    if (clientDisconnects) {
      expect(errorOutput).toBeUndefined()
      expect(observeStreamError).not.toHaveBeenCalled()
    }
    else {
      expect(errorOutput?.data).toContain('Upstream timeout')
      expect(observeStreamError).toHaveBeenCalledTimes(1)
    }
  })
})

describe('request-timeout helpers', () => {
  test('disableIdleTimeout delegates to Bun server timeout with 0 seconds', () => {
    const timeout = mock()
    const request = new Request('http://localhost/v1/messages')
    disableIdleTimeout({ timeout }, request)
    expect(timeout).toHaveBeenCalledTimes(1)
    expect(timeout).toHaveBeenCalledWith(request, 0)
  })

  test('disableIdleTimeout is a no-op when timeout is unavailable', () => {
    const request = new Request('http://localhost/v1/messages')
    expect(() => disableIdleTimeout(null, request)).not.toThrow()
    expect(() => disableIdleTimeout({}, request)).not.toThrow()
  })
})

describe('slow inference routes disable the Bun idle timeout unconditionally', () => {
  test.each([
    { name: '/messages non-streaming', create: createMessageRoutes, path: '/messages' },
    { name: '/chat/completions non-streaming', create: createCompletionRoutes, path: '/chat/completions' },
    { name: '/decisions', create: createDecisionRoutes, path: '/decisions' },
    { name: '/systemone', create: createSystemOneRoutes, path: '/systemone' },
  ])('$name', async ({ create, path }) => {
    const originalRateLimit = authStore.rateLimitSeconds
    authStore.rateLimitSeconds = undefined
    const timeout = mock()
    const app = create()
    Reflect.set(app, 'server', { timeout })
    try {
      const response = await app.handle(new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'missing-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      }))
      await response.text()
      expect(timeout).toHaveBeenCalledWith(expect.any(Request), 0)
    }
    finally {
      authStore.rateLimitSeconds = originalRateLimit
    }
  })
})

describe('stream ownership before the first chunk', () => {
  test('runStrategy cleans up the upstream signal when a stream is never iterated', async () => {
    const clientController = new AbortController()
    const cleanup = mock(() => {})
    const strategy: ExecutionStrategy<AsyncIterable<string>, string> = {
      execute: async () => (async function* () {})(),
      isStream: (_r): _r is AsyncIterable<string> => true,
      translateResult: () => null,
      translateStreamChunk: () => null,
    }

    const result = await runStrategy(strategy, { signal: new AbortController().signal, clientSignal: clientController.signal, cleanup })
    expect(result.kind).toBe('stream')
    expect(cleanup).not.toHaveBeenCalled()

    clientController.abort()
    clientController.abort()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  test('the target releases its queue slot when a stream is never iterated', async () => {
    const requestQueue = new UpstreamRequestQueue({ concurrency: 1, maxRetries: 0 })
    const clientController = new AbortController()
    const { target } = createTestGitHubTarget(
      async () => new Response('data: {"id":"chunk"}\n\n', { headers: { 'content-type': 'text/event-stream' } }),
      { queue: requestQueue },
    )

    await requireOp(target, 'chatCompletions')(
      { model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }], stream: true },
      { signal: clientController.signal },
    )

    expect(requestQueue.snapshot().active).toBe(1)
    clientController.abort()
    expect(requestQueue.snapshot().active).toBe(0)
  })
})

describe('upstream error diagnostics', () => {
  const originalConsolaError = consola.error
  afterEach(() => {
    consola.error = originalConsolaError
  })

  test.each([
    {
      name: 'logs upstream status and empty body details',
      rawBody: '',
      status: 400,
      statusText: 'Bad Request',
      expectedBody: { error: { message: 'Failed to create embeddings', type: 'upstream_error' } },
      expectedLog: { status: 400, statusText: 'Bad Request', rawBody: '<empty>' },
    },
    {
      name: 'preserves plain text upstream rate limit errors',
      rawBody: 'too many requests\n',
      status: 429,
      statusText: 'Too Many Requests',
      expectedBody: { error: { message: 'too many requests', type: 'rate_limit_error' } },
      expectedLog: { status: 429, statusText: 'Too Many Requests', body: { error: { message: 'too many requests', type: 'rate_limit_error' } }, rawBody: 'too many requests\n' },
    },
    {
      name: 'classifies upstream 529 as overloaded_error',
      rawBody: 'overloaded\n',
      status: 529,
      statusText: 'Overloaded',
      expectedBody: { error: { message: 'overloaded', type: 'overloaded_error' } },
      expectedLog: undefined,
    },
  ])('$name', async ({ rawBody, status, statusText, expectedBody, expectedLog }) => {
    const errorLogs: Array<unknown[]> = []
    consola.error = ((...args: unknown[]) => {
      errorLogs.push(args)
    }) as typeof consola.error

    const { target } = createTestGitHubTarget(async () => new Response(rawBody, { status, statusText, headers: { 'content-type': 'text/plain' } }))

    await expect(requireOp(target, 'embeddings')({ model: 'text-embedding-3-small', input: ['hello'] })).rejects.toMatchObject({ status, body: expectedBody })
    if (expectedLog) {
      expect(errorLogs).toHaveLength(1)
      expect(errorLogs[0]?.[0]).toBe('Upstream error:')
      expect(errorLogs[0]?.[1]).toMatchObject(expectedLog)
    }
  })

  test('retries queued upstream rate limit responses before surfacing success', async () => {
    const { queue: requestQueue } = createDeterministicQueue({ maxRetries: 1, baseDelayMs: 25, maxDelayMs: 25 })
    let calls = 0
    const { target } = createTestGitHubTarget(async () => {
      calls++
      return calls === 1
        ? new Response('too many requests\n', { status: 429, statusText: 'Too Many Requests' })
        : Response.json({ object: 'list', data: [{ object: 'embedding', embedding: [0.1, 0.2], index: 0 }], model: 'text-embedding-3-small', usage: { prompt_tokens: 1, total_tokens: 1 } })
    }, { queue: requestQueue })

    const response = await requireOp(target, 'embeddings')({ model: 'text-embedding-3-small', input: ['hello'] })
    expect(response.data).toHaveLength(1)
    expect(calls).toBe(2)
  })

  test('threads the serialized model and pipeline recovery into a typed terminal 529', async () => {
    consola.error = ((..._args: unknown[]) => {}) as typeof consola.error
    const events: Array<Record<string, unknown>> = []
    let serializedModel: unknown
    const requestQueue = new UpstreamRequestQueue(
      { concurrency: 1, maxRetries: 0, recoveryBudgetMs: 1_000 },
      { logger: { warn: () => {}, info: (_m, fields) => events.push(fields as unknown as Record<string, unknown>) } },
    )
    const { target } = createTestGitHubTarget(async (_input, init) => {
      serializedModel = JSON.parse(String(init?.body)).model
      return new Response('overloaded', { status: 529, headers: { 'retry-after': '3' } })
    }, { queue: requestQueue })

    let error: unknown
    try {
      await requireOp(target, 'messages')(
        { model: 'claude-opus-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        { recovery: { requestId: 'pipeline-request', callerRequestId: 'caller-request', retryCount: 0 } },
      )
    }
    catch (caught) {
      error = caught
    }

    expect(serializedModel).toBe('claude-opus-5')
    expect(error).toBeInstanceOf(TerminalUpstreamRecoveryError)
    const terminal = error as TerminalUpstreamRecoveryError
    expect(terminal).toMatchObject({ status: 529, recovery: { requestId: 'pipeline-request', sourceModel: 'claude-opus-5' } })
    expect(terminal.headers.get('retry-after')).toBe('3')
    expect(terminal.toResponse().headers.get('retry-after')).toBe('3')
    expect(events).toContainEqual(expect.objectContaining({
      requestId: 'pipeline-request',
      callerRequestId: 'caller-request',
      effectiveModel: 'claude-opus-5',
      activeSlots: 1,
      maxSlots: 1,
      pendingDepth: 0,
    }))
  })

  test('offers an existing model cooldown through the target without a second fetch', async () => {
    consola.error = ((..._args: unknown[]) => {}) as typeof consola.error
    const requestQueue = new UpstreamRequestQueue({ concurrency: 1, maxRetries: 0, recoveryBudgetMs: 1_000 }, { logger: { warn: () => {} } })
    let fetchCalls = 0
    const fetchImpl = async () => {
      fetchCalls++
      return new Response('overloaded', { status: 529, headers: { 'retry-after': '3' } })
    }
    const payload = { model: 'claude-opus-5', max_tokens: 16, messages: [{ role: 'user' as const, content: 'hi' }] }

    const { target } = createTestGitHubTarget(fetchImpl, { queue: requestQueue })
    const messages = requireOp(target, 'messages')
    await expect(messages(payload)).rejects.toBeInstanceOf(TerminalUpstreamRecoveryError)
    await expect(messages(payload, {
      recovery: { requestId: 'second-request', retryCount: 0 },
      offerLocalModelCooldown: true,
    })).rejects.toBeInstanceOf(LocalModelCooldownError)
    expect(fetchCalls).toBe(1)
  })

  test('rejects a fallback waiter when the target cools before its grant', async () => {
    const queue = new UpstreamRequestQueue(
      { concurrency: 1, maxRetries: 0, recoveryBudgetMs: 1_000 },
      { logger: { warn: () => {} }, setTimeout: ((() => 1 as unknown as ReturnType<typeof setTimeout>) as unknown) as typeof setTimeout, clearTimeout: (() => {}) as typeof clearTimeout },
    )
    const targetResponse = Promise.withResolvers<Response>()
    const targetInFlight = queue.dispatch(() => targetResponse.promise, {
      method: 'POST',
      url: 'https://api.githubcopilot.com/responses',
      effectiveModel: 'target',
    })
    await Promise.resolve()

    let fallbackFetches = 0
    let fallbackOutcome = 'pending'
    void queue.dispatch(() => {
      fallbackFetches++
      return Promise.resolve(Response.json({ ok: true }))
    }, {
      method: 'POST',
      url: 'https://api.githubcopilot.com/responses',
      effectiveModel: 'target',
      recovery: { requestId: 'fallback-request', retryCount: 0, sourceModel: 'source' },
      fallbackAttempt: true,
    }).then(() => fallbackOutcome = 'resolved', () => fallbackOutcome = 'rejected')

    targetResponse.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '2' } }))
    ;(await targetInFlight).release()
    for (let i = 0; i < 5; i++)
      await Promise.resolve()

    expect(fallbackOutcome).toBe('rejected')
    expect(fallbackFetches).toBe(0)
  })
})

describe('completion POSTs are not replayed on ambiguous upstream failures', () => {
  function buildReplayClient(status: number, calls: { n: number }) {
    const { queue: requestQueue } = createDeterministicQueue()
    return createTestGitHubTarget(async () => {
      calls.n++
      return calls.n === 1 ? new Response('upstream failed', { status }) : Response.json({ id: 'msg_1', content: [] })
    }, { queue: requestQueue }).target
  }

  const messagesPayload = { model: 'claude-opus-5', max_tokens: 16, messages: [{ role: 'user' as const, content: 'hi' }] }

  test.each([408, 500, 502, 503, 504])('createMessages does not replay upstream %d', async (status) => {
    const calls = { n: 0 }
    await expect(requireOp(buildReplayClient(status, calls), 'messages')(messagesPayload)).rejects.toMatchObject({ status })
    expect(calls.n).toBe(1)
  })

  test.each([429, 529])('createMessages still replays upstream %d', async (status) => {
    const calls = { n: 0 }
    await requireOp(buildReplayClient(status, calls), 'messages')(messagesPayload)
    expect(calls.n).toBe(2)
  })

  test('createResponses does not replay upstream 500', async () => {
    const calls = { n: 0 }
    await expect(requireOp(buildReplayClient(500, calls), 'responses')({ model: 'gpt-5.6-sol', input: [] })).rejects.toMatchObject({ status: 500 })
    expect(calls.n).toBe(1)
  })

  test('createChatCompletions does not replay upstream 502', async () => {
    const calls = { n: 0 }
    await expect(requireOp(buildReplayClient(502, calls), 'chatCompletions')({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({ status: 502 })
    expect(calls.n).toBe(1)
  })

  test('getModels replays upstream 500 with the billing API version', async () => {
    const calls = { n: 0 }
    const versions: (string | null)[] = []
    const { queue: requestQueue } = createDeterministicQueue()
    const { target } = createTestGitHubTarget(async (_url, init) => {
      versions.push(new Headers(init?.headers).get('x-github-api-version'))
      calls.n++
      return calls.n === 1 ? new Response('boom', { status: 500 }) : Response.json({ object: 'list', data: [] })
    }, { queue: requestQueue })

    await target.getModels()
    expect(calls.n).toBe(2)
    expect(versions).toEqual(['2026-08-01', '2026-08-01'])
  })
})
