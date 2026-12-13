import type { ServerSentEventMessage } from 'fetch-event-stream'

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import consola from 'consola'

import { CopilotClient } from '~/clients'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import { formatElapsed, getOrCreateRequestCorrelation, logRecoveryEvent } from '~/lib/request-logger'
import { createServer, toErrorResponse } from '~/server'
import { createAccountRuntime, modelCache, runtimeStore, runWithAccountRuntime } from '~/state'
import { TranslationFailure } from '~/translator/anthropic/translation-issue'
import { buildModel, buildModelsResponse, createApp, restoreStateSnapshot, saveStateSnapshot } from './helpers'

// Mock sleep before importing retry so backoff delays are observed without waiting.
const sleepMock = mock((_ms: number) => Promise.resolve())
await mock.module('../src/util/sleep', () => ({ sleep: sleepMock }))
const { retryWithBackoff, formatErrorMessage } = await import('../src/lib/retry')

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[\\d+m`, 'g')
const DURATION_RE = /^\d+(?:ms|s)$/
const TIMEOUT_BODY = { type: 'error', error: { message: 'Upstream request timed out before a response was received.', type: 'timeout_error' } }

function useCreateChatCompletionsSnapshot() {
  let original: typeof CopilotClient.prototype.createChatCompletions
  beforeEach(() => {
    original = CopilotClient.prototype.createChatCompletions
  })
  afterEach(() => {
    CopilotClient.prototype.createChatCompletions = original
  })
}

function makeMessagesReq(options?: { stream?: boolean, callerRequestId?: string }) {
  return new Request('http://localhost/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(options?.callerRequestId ? { 'x-request-id': options.callerRequestId } : {}) },
    body: JSON.stringify({ model: 'claude-haiku-4.5', max_tokens: 64, stream: options?.stream ?? false, messages: [{ role: 'user', content: 'Hello!' }] }),
  })
}

const withCode = <T extends Error>(error: T, code: string): T => Object.assign(error, { code })
const abortError = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
const bunTimeoutError = () => new DOMException('The operation timed out.', 'TimeoutError')
function nodeCauseError(msg: string, name: string, code: string, top = 'fetch failed') {
  return new TypeError(top, { cause: withCode(Object.assign(new Error(msg), { name }), code) })
}
function dualStackError(codes: Array<string>) {
  const leaves = codes.map((code, i) => withCode(new Error(`connect ${code} leg-${i}`), code))
  return new TypeError('fetch failed', { cause: withCode(new AggregateError(leaves, 'all connect attempts failed'), codes[0]!) })
}
function throwingCauseError() {
  const err = new Error('fetch failed')
  Object.defineProperty(err, 'cause', {
    get() {
      throw new Error('cause getter exploded')
    },
  })
  return err
}

// onAfterResponse runs asynchronously after app.handle() resolves.
const drainAccessLog = () => new Promise(resolve => setTimeout(resolve, 50))

async function captureAccessLogLine(options: { request?: Request, reject?: () => Promise<never>, callerRequestId?: string, severity?: 'debug' | 'warn' | 'error' } = {}): Promise<string> {
  const lines: Array<string> = []
  const originalLevel = consola.level
  const output = spyOn(consola, options.severity ?? 'error').mockImplementation(Object.assign((message: unknown) => {
    if (typeof message === 'string') {
      const line = message.replace(ANSI_RE, '')
      if (line.startsWith('<- '))
        lines.push(line)
    }
  }, { raw: () => {} }) as unknown as typeof consola.error)

  try {
    if (options.severity === 'debug')
      consola.level = 4
    if (options.reject)
      CopilotClient.prototype.createChatCompletions = options.reject as never
    await createServer().handle(options.request ?? makeMessagesReq({ callerRequestId: options.callerRequestId }))
    await drainAccessLog()
  }
  finally {
    consola.level = originalLevel
    output.mockRestore()
  }
  expect(lines).toHaveLength(1)
  return lines[0]!
}

function parseAccessLogLine(line: string) {
  const [_arrow, _method, _path, status, elapsed] = line.split(' ')
  return { status, elapsed }
}

describe('Error classification in onError handler', () => {
  useCreateChatCompletionsSnapshot()

  test.each([
    { name: 'AbortError (Error subclass) returns 504', makeError: abortError, stream: false, status: 504, body: TIMEOUT_BODY },
    { name: 'Bun fetch TimeoutError returns 504 (stream=false)', makeError: bunTimeoutError, stream: false, status: 504, body: TIMEOUT_BODY },
    { name: 'Bun fetch TimeoutError returns 504 (stream=true)', makeError: bunTimeoutError, stream: true, status: 504, body: TIMEOUT_BODY },
    { name: 'Node fetch HeadersTimeoutError returns 504 (stream=false)', makeError: () => nodeCauseError('Headers Timeout Error', 'HeadersTimeoutError', 'UND_ERR_HEADERS_TIMEOUT'), stream: false, status: 504, body: TIMEOUT_BODY },
    { name: 'Node fetch HeadersTimeoutError returns 504 (stream=true)', makeError: () => nodeCauseError('Headers Timeout Error', 'HeadersTimeoutError', 'UND_ERR_HEADERS_TIMEOUT'), stream: true, status: 504, body: TIMEOUT_BODY },
    { name: 'Node connection refusal still returns 500, not 504', makeError: () => nodeCauseError('connect ECONNREFUSED 127.0.0.1:443', 'Error', 'ECONNREFUSED'), stream: false, status: 500, body: { type: 'error', error: { message: 'fetch failed', type: 'error' } } },
    { name: 'Generic Error returns 500', makeError: () => new Error('Something went wrong'), stream: false, status: 500, body: { type: 'error', error: { message: 'Something went wrong', type: 'error' } } },
    { name: 'HTTPError returns upstream status code via toResponse()', makeError: () => new HTTPError(429, { error: { message: 'Upstream error', type: 'error' } }), stream: false, status: 429, body: { type: 'error', error: { message: 'Upstream error', type: 'error' } } },
  ])('$name', async ({ makeError, stream, status, body }) => {
    CopilotClient.prototype.createChatCompletions = () => Promise.reject(makeError())
    const response = await createApp('messages').handle(makeMessagesReq({ stream }))
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual(body)
  })
})

describe('Timeout classification: Node dual-stack and cause-chain edges', () => {
  useCreateChatCompletionsSnapshot()

  test.each([
    { name: 'dual-stack connect with a timed-out leg returns 504', makeError: () => dualStackError(['ETIMEDOUT', 'ECONNREFUSED']), status: 504, body: TIMEOUT_BODY },
    { name: 'dual-stack connect with the timed-out leg buried returns 504', makeError: () => dualStackError(['ECONNREFUSED', 'ETIMEDOUT']), status: 504, body: undefined },
    { name: 'dual-stack connect with every leg refused still returns 500', makeError: () => dualStackError(['ECONNREFUSED', 'ECONNREFUSED']), status: 500, body: { type: 'error', error: { message: 'fetch failed', type: 'error' } } },
    { name: 'ConnectTimeoutError on the cause returns 504', makeError: () => nodeCauseError('Connect Timeout Error', 'ConnectTimeoutError', 'UND_ERR_CONNECT_TIMEOUT'), status: 504, body: undefined },
    { name: 'a cause that throws on read degrades to 500, not a crash', makeError: throwingCauseError, status: 500, body: { type: 'error', error: { message: 'fetch failed', type: 'error' } } },
  ])('$name', async ({ makeError, status, body }) => {
    CopilotClient.prototype.createChatCompletions = () => Promise.reject(makeError())
    const response = await createApp('messages').handle(makeMessagesReq())
    expect(response.status).toBe(status)
    if (body)
      expect(await response.json()).toEqual(body)
  })
})

describe('toErrorResponse maps every thrown value to a client response', () => {
  const mapError = (code: string, error: unknown) => toErrorResponse({ code, error })
  const hostileProxy = () => new Proxy({}, {
    has() {
      throw new TypeError('has trap blew up')
    },
  })
  class ThrowingStatusError extends Error {
    get status(): number {
      throw new TypeError('status getter blew up')
    }
  }

  test('is total: every thrown shape produces a Response, never undefined', () => {
    const shapes: unknown[] = [undefined, null, 'boom', 42, new Error('Something went wrong'), new HTTPError(400, { error: { message: 'bad', type: 'invalid_request_error' } }), { status: 502, message: 'bad gateway' }, hostileProxy()]
    for (const shape of shapes)
      expect(mapError('UNKNOWN', shape)).toBeInstanceOf(Response)
  })

  test('an unmatched route returns 404 through the real server', async () => {
    const response = await createServer().handle(new Request('http://localhost/api/tags'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: { message: 'Unknown endpoint. Check the request path.', type: 'not_found_error' } })
    await drainAccessLog()
  })

  test('a malformed JSON body returns 400 through the real server', async () => {
    const response = await createServer().handle(new Request('http://localhost/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{ not valid json' }))
    expect(response.status).toBe(400)
    await drainAccessLog()
  })

  test.each([
    { name: 'a 4xx from a thrown error is classified as invalid_request_error', code: 'PARSE', error: { status: 400, message: 'bad json' }, status: 400, expectedBody: { error: { type: 'invalid_request_error' } } },
    { name: 'a 5xx keeps the generic error type', code: 'UNKNOWN', error: new Error('Something went wrong'), status: 500, expectedBody: { error: { message: 'Something went wrong', type: 'error' } } },
    { name: 'a ValidationError-shaped throw maps to 422', code: 'VALIDATION', error: { status: 422, message: 'bad' }, status: 422, expectedBody: undefined },
    { name: 'an unwrapped TranslationFailure surfaces its own 502, not 500', code: 'UNKNOWN', error: new TranslationFailure('Upstream response contained no choices', { status: 502, kind: 'upstream_no_choices' }), status: 502, expectedBody: undefined },
    { name: 'a plain Error with no status still returns 500', code: 'UNKNOWN', error: new Error('Something went wrong'), status: 500, expectedBody: undefined },
    { name: 'a thrown non-Error value returns 500, never undefined', code: 'UNKNOWN', error: 'boom', status: 500, expectedBody: undefined },
    { name: 'a non-numeric status is ignored', code: 'UNKNOWN', error: { status: '404', message: 'nope' }, status: 500, expectedBody: undefined },
    { name: 'a status getter that throws degrades to 500 instead of escaping', code: 'UNKNOWN', error: new ThrowingStatusError('boom'), status: 500, expectedBody: undefined },
    { name: 'a Proxy whose has-trap throws degrades to 500 instead of escaping', code: 'UNKNOWN', error: hostileProxy(), status: 500, expectedBody: undefined },
  ])('$name', async ({ code, error, status, expectedBody }) => {
    const response = mapError(code, error)
    expect(response.status).toBe(status)
    if (expectedBody)
      expect(await response.json()).toMatchObject(expectedBody)
  })

  test('an out-of-range or non-integer status never reaches the client', () => {
    for (const status of [200, 302, 99, 600, 404.5, Number.NaN])
      expect(mapError('UNKNOWN', { status, message: 'nope' }).status).toBe(500)
  })

  test('a thrown HTTPError keeps its envelope and headers', async () => {
    const error = new HTTPError(429, { error: { message: 'Upstream error', type: 'rate_limit_error' } }, { headers: { 'retry-after': '7' } })
    const response = mapError('HTTP', error)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('7')
    expect(await response.json()).toEqual({ error: { message: 'Upstream error', type: 'rate_limit_error' } })
  })
})

describe('Streaming error handling', () => {
  useCreateChatCompletionsSnapshot()

  test.each([
    { name: 'converts TimeoutError to Anthropic SSE error event', makeError: bunTimeoutError },
    { name: 'converts AbortError to the same timeout SSE error event', makeError: abortError },
    { name: 'converts Node BodyTimeoutError to the same timeout SSE error event', makeError: () => nodeCauseError('Body Timeout Error', 'BodyTimeoutError', 'UND_ERR_BODY_TIMEOUT', 'terminated') },
  ])('$name', async ({ makeError }) => {
    CopilotClient.prototype.createChatCompletions = () => Promise.resolve((async function* (): AsyncGenerator<ServerSentEventMessage, void, unknown> {
      await Promise.resolve()
      throw makeError()
    })())

    const response = await createApp('messages').handle(makeMessagesReq({ stream: true }))
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('event: error')
    expect(body).toContain('Upstream streaming request timed out. Please retry.')
  })
})

describe('Access-log status code matches the client response', () => {
  useCreateChatCompletionsSnapshot()

  test.each([
    { name: 'logs 504 for a timeout, not 500', makeError: bunTimeoutError, severity: 'error' as const, expectedStatus: '504' },
    { name: 'logs 504 for a Node-shaped timeout', makeError: () => nodeCauseError('Headers Timeout Error', 'HeadersTimeoutError', 'UND_ERR_HEADERS_TIMEOUT'), severity: 'error' as const, expectedStatus: '504' },
    { name: 'logs 500 for a generic error', makeError: () => new Error('Something went wrong'), severity: 'error' as const, expectedStatus: '500' },
    { name: 'logs the upstream status for an HTTPError', makeError: () => new HTTPError(429, { error: { message: 'Upstream error', type: 'error' } }), severity: 'warn' as const, expectedStatus: '429' },
  ])('$name', async ({ makeError, severity, expectedStatus }) => {
    const line = await captureAccessLogLine({ reject: () => Promise.reject(makeError()), severity })
    expect(parseAccessLogLine(line).status).toBe(expectedStatus)
  })

  test('logs the caller request id alongside the unique internal id', async () => {
    const line = await captureAccessLogLine({ reject: () => Promise.reject(new Error('Something went wrong')), callerRequestId: 'caller request/id' })
    expect(line).toContain('callerRid=caller_request/id')
    expect(line).toMatch(/\brid=[\da-f]{8}\b/)
  })

  test('an M365 gate refusal logs and records the actual 400 status', async () => {
    const target = createAccountRuntime('office', { upstream: 'm365' })
    const request = new Request('http://localhost/v1/chat/completions', { method: 'POST' })
    const { requestId } = getOrCreateRequestCorrelation(request)
    const warn = spyOn(consola, 'warn').mockImplementation(Object.assign(() => {}, { raw: () => {} }) as unknown as typeof consola.warn)
    try {
      const response = await runWithAccountRuntime(target, () => createServer().handle(request))
      expect(response.status).toBe(400)
      await drainAccessLog()

      const snapshot = runtimeStore.requests.snapshot()
      expect(snapshot.recent.find(r => r.requestId === requestId)).toMatchObject({ state: 'failed', status: 400, errorSummary: 'HTTP 400 (invalid_request_error)' })
      expect(snapshot.active.some(r => r.requestId === requestId)).toBe(false)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('400'))
    }
    finally {
      warn.mockRestore()
    }
  })
})

describe('Access-log model mapping matches the request record', () => {
  useCreateChatCompletionsSnapshot()
  let state: ReturnType<typeof saveStateSnapshot>
  let originalRewrites: unknown

  beforeEach(() => {
    state = saveStateSnapshot()
    const config = getCachedConfig() as Record<string, unknown>
    originalRewrites = config.modelRewrites
    config.modelRewrites = [{ from: 'claude-haiku-4.5', to: 'claude-sonnet-4.5' }]
    modelCache.cacheModels(buildModelsResponse(buildModel('claude-haiku-4.5'), buildModel('claude-sonnet-4.5')))
  })

  afterEach(() => {
    ;(getCachedConfig() as Record<string, unknown>).modelRewrites = originalRewrites
    restoreStateSnapshot(state)
  })

  test('a rewritten request that fails upstream logs the rewrite the Dashboard records', async () => {
    const line = await captureAccessLogLine({
      reject: () => Promise.reject(new HTTPError(400, { error: { message: 'Bad request', type: 'invalid_request_error' } })),
      severity: 'warn',
    })
    expect(parseAccessLogLine(line).status).toBe('400')
    expect(line).toContain('model=claude-haiku-4.5 -[CONFIG_REWRITE]-> claude-sonnet-4.5')
    expect(runtimeStore.requests.snapshot().recent[0]).toMatchObject({ requestedModel: 'claude-haiku-4.5', effectiveModel: 'claude-sonnet-4.5' })
  })
})

describe('Access-log elapsed duration is real on every path', () => {
  test.each([
    { name: 'an unmatched route logs a real duration, not NaNs', url: 'http://localhost/api/tags', severity: 'warn' as const, expectedStatus: '404' },
    { name: 'a matched route still logs a real duration', url: 'http://localhost/health', severity: 'debug' as const, expectedStatus: '200' },
  ])('$name', async ({ url, severity, expectedStatus }) => {
    const line = await captureAccessLogLine({ request: new Request(url), severity })
    expect(line).not.toContain('NaN')
    const { status, elapsed } = parseAccessLogLine(line)
    expect(status).toBe(expectedStatus)
    expect(elapsed).toMatch(DURATION_RE)
  })

  test('default logging omits a successful request but still completes its Dashboard record', async () => {
    const request = new Request('http://localhost/health')
    const { requestId } = getOrCreateRequestCorrelation(request)
    const originalLevel = consola.level
    const noopLog = Object.assign(() => {}, { raw: () => {} }) as unknown as typeof consola.debug
    const spies = [
      ...(['debug', 'info', 'warn', 'error'] as const).map(level => spyOn(consola, level).mockImplementation(noopLog)),
      spyOn(console, 'log').mockImplementation(() => {}),
    ]
    try {
      consola.level = 3
      expect((await createServer().handle(request)).status).toBe(200)
      await drainAccessLog()
      const snapshot = runtimeStore.requests.snapshot()
      expect(snapshot.recent.find(r => r.requestId === requestId)?.status).toBe(200)
      expect(snapshot.active).toHaveLength(0)
      for (const spy of spies)
        expect(spy.mock.calls.filter(([m]) => typeof m === 'string' && m.replace(ANSI_RE, '').startsWith('<- '))).toHaveLength(0)
    }
    finally {
      consola.level = originalLevel
      for (const spy of spies) spy.mockRestore()
    }
  })

  test('a matched route returns its real body, not a leaked hook return', async () => {
    const response = await createServer().handle(new Request('http://localhost/health'))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'ok' })
    await drainAccessLog()
  })

  test('formatElapsed renders - rather than NaNs when the start is missing', () => {
    expect(formatElapsed(undefined)).toBe('-')
    expect(formatElapsed(Number.NaN)).toBe('-')
  })

  test('formatElapsed still formats a real duration', () => {
    expect(formatElapsed(Date.now())).toMatch(DURATION_RE)
    expect(formatElapsed(Date.now() - 2_000)).toMatch(/^\ds$/)
  })
})

describe('Request correlation and recovery logging', () => {
  test('preserves caller x-request-id on the public response', async () => {
    const response = await createServer().handle(new Request('http://localhost/health', { headers: { 'x-request-id': 'caller-request-id' } }))
    expect(response.headers.get('x-request-id')).toBe('caller-request-id')
  })

  test('uses a unique internal id while preserving a reused caller request id', () => {
    const first = getOrCreateRequestCorrelation(new Request('http://localhost', { headers: { 'x-request-id': 'caller-reused-id' } }))
    const second = getOrCreateRequestCorrelation(new Request('http://localhost', { headers: { 'x-request-id': 'caller-reused-id' } }))
    expect(first.requestId).not.toBe(second.requestId)
    expect(first).toMatchObject({ callerRequestId: 'caller-reused-id', responseRequestId: 'caller-reused-id' })
    expect(second.callerRequestId).toBe('caller-reused-id')
  })

  test('reuses one correlation record for the same Request object', () => {
    const request = new Request('http://localhost')
    expect(getOrCreateRequestCorrelation(request)).toBe(getOrCreateRequestCorrelation(request))
  })

  test('structured recovery events emit only allowlisted scalar fields', () => {
    const calls: Array<Array<unknown>> = []
    logRecoveryEvent({
      requestId: 'internal-id',
      accountName: 'work account\n',
      callerRequestId: `caller id\n${'x'.repeat(200)}`,
      event: 'retry',
      retryCount: 1,
      status: 529,
      decision: 'retry',
      payload: { prompt: 'secret' },
      headers: { authorization: 'Bearer secret' },
      token: 'secret',
    } as never, { info: (...args: Array<unknown>) => calls.push(args) })

    expect(calls).toEqual([['Upstream recovery', {
      requestId: 'internal-id',
      accountName: 'work_account_',
      callerRequestId: `caller_id_${'x'.repeat(118)}`,
      event: 'retry',
      retryCount: 1,
      status: 529,
      decision: 'retry',
    }]])
  })

  test('default recovery logs are concise, safe, and keep terminal summaries', () => {
    const warn = spyOn(consola, 'warn').mockImplementation(Object.assign(() => {}, { raw: () => {} }) as unknown as typeof consola.warn)
    try {
      logRecoveryEvent({ requestId: 'normal-grant-id', event: 'grant', effectiveModel: 'gpt-5.6-luna', queueWaitMs: 0, decision: 'granted' })
      logRecoveryEvent({ requestId: 'retry-id', event: 'retry', retryCount: 1, status: 429, effectiveModel: 'gpt-5.6-luna', decision: 'retry' })
      logRecoveryEvent({ requestId: 'recovered-id', accountName: 'account1', event: 'retry', retryCount: 1, status: 200, effectiveModel: 'gpt\nforged', decision: 'recovered' })
      logRecoveryEvent({ requestId: 'rate-limit-id', event: 'budget', retryCount: 1, status: 429, effectiveModel: 'gpt-5.6-luna', scope: 'account', remainingBudgetMs: 12_000, decision: 'retry-limit' })
      expect(warn.mock.calls).toEqual([
        ['Upstream recovery recovered account=account1 status=200 model=gpt\\nforged retry=1 rid=recovere'],
        ['Upstream rate limit retry-limit status=429 model=gpt-5.6-luna scope=account retry=1 budget=12s rid=rate-lim'],
      ])
    }
    finally {
      warn.mockRestore()
    }
  })
})

describe('retryWithBackoff', () => {
  beforeEach(() => sleepMock.mockClear())

  test('returns result on first success', async () => {
    const fn = mock(() => Promise.resolve('ok'))
    expect(await retryWithBackoff(fn)).toBe('ok')
    expect(fn).toHaveBeenCalledTimes(1)
    expect(sleepMock).not.toHaveBeenCalled()
  })

  test('retries on transient error then succeeds', async () => {
    let calls = 0
    const fn = mock(() => ++calls <= 2 ? Promise.reject(new Error('network failure')) : Promise.resolve('recovered'))
    expect(await retryWithBackoff(fn)).toBe('recovered')
    expect(fn).toHaveBeenCalledTimes(3)
    expect(sleepMock.mock.calls.map(c => c[0])).toEqual([5_000, 10_000])
  })

  test('exhausts all retries then throws', async () => {
    const fn = mock(() => Promise.reject(new Error('persistent failure')))
    await expect(retryWithBackoff(fn, { maxRetries: 3 })).rejects.toThrow('persistent failure')
    expect(fn).toHaveBeenCalledTimes(4)
    expect(sleepMock.mock.calls.map(c => c[0])).toEqual([5_000, 10_000, 20_000])
  })

  test('skips retry when shouldRetry returns false', async () => {
    const httpError = new HTTPError(401, { error: { message: 'Unauthorized', type: 'auth_error' } })
    const fn = mock(() => Promise.reject(httpError))
    await expect(retryWithBackoff(fn, { shouldRetry: e => !(e instanceof HTTPError) })).rejects.toThrow(httpError)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(sleepMock).not.toHaveBeenCalled()
  })

  test('calls onRetry callback before each retry', async () => {
    let calls = 0
    const fn = mock(() => ++calls <= 2 ? Promise.reject(new Error('fail')) : Promise.resolve('ok'))
    const onRetry = mock((_error: unknown, _attempt: number, _delayMs: number) => {})
    await retryWithBackoff(fn, { onRetry })
    expect(onRetry.mock.calls.map(([, attempt, delay]) => [attempt, delay])).toEqual([[0, 5_000], [1, 10_000]])
  })

  test('respects custom baseDelayMs', async () => {
    let calls = 0
    await retryWithBackoff(mock(() => ++calls <= 1 ? Promise.reject(new Error('fail')) : Promise.resolve('ok')), { baseDelayMs: 1_000 })
    expect(sleepMock.mock.calls[0]![0]).toBe(1_000)
  })
})

describe('formatErrorMessage', () => {
  test('extracts message from Error', () => {
    expect(formatErrorMessage(new Error('test'))).toBe('test')
  })

  test('converts non-Error to string', () => {
    expect(formatErrorMessage('raw string')).toBe('raw string')
    expect(formatErrorMessage(42)).toBe('42')
    expect(formatErrorMessage(null)).toBe('null')
  })
})
