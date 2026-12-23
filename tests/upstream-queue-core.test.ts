import { describe, expect, test } from 'bun:test'

import {
  createDefaultUpstreamRequestQueue,
  parseRetryAfterMs,
  UpstreamRequestQueue,
} from '~/targets/upstream-queue'
import { createDeterministicQueue } from './helpers/upstream-transport'

const MESSAGES_URL = 'https://api.githubcopilot.com/v1/messages'
const okResponse = () => Promise.resolve(new Response('ok'))

describe('parseRetryAfterMs', () => {
  test.each([
    { name: 'parses delta seconds', headers: { 'retry-after': '2.5' } as Record<string, string>, now: 1_000, expected: 2_500 },
    { name: 'parses HTTP dates', headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' } as Record<string, string>, now: Date.parse('Wed, 21 Oct 2015 07:27:55 GMT'), expected: 5_000 },
    { name: 'uses the upstream Date header as the HTTP-date reference', headers: { 'date': 'Wed, 21 Oct 2015 07:27:55 GMT', 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' } as Record<string, string>, now: Date.parse('Thu, 22 Oct 2015 07:27:55 GMT'), expected: 5_000 },
    { name: 'rejects a numeric Retry-After value that overflows milliseconds', headers: { 'retry-after': '9'.repeat(400) } as Record<string, string>, now: 1_000, expected: undefined },
  ])('$name', ({ headers, now, expected }) => {
    expect(parseRetryAfterMs(new Headers(headers), now)).toBe(expected)
  })

  test.each(['2.5 seconds', '-1', 'Infinity', '1e3'])(
    'rejects non-grammar Retry-After value %s',
    (value) => {
      expect(parseRetryAfterMs(new Headers({ 'retry-after': value }), 1_000)).toBeUndefined()
    },
  )
})

describe('UpstreamRequestQueue', () => {
  test('default queue allows 32 concurrent upstream responses', async () => {
    const queue = createDefaultUpstreamRequestQueue()
    const responses = []
    let calls = 0

    for (let i = 0; i < 32; i++) {
      responses.push(await queue.dispatch(() => {
        calls++
        return okResponse()
      }, { method: 'POST', url: MESSAGES_URL }))
    }

    const blocked = queue.dispatch(() => {
      calls++
      return okResponse()
    }, { method: 'POST', url: MESSAGES_URL })

    await Promise.resolve()
    expect(calls).toBe(32)

    responses[0]!.release()
    const thirtyThird = await blocked
    expect(calls).toBe(33)

    thirtyThird.release()
    for (const response of responses.slice(1))
      response.release()
  })

  test('retries upstream 429 using Retry-After before returning a successful response', async () => {
    const { queue, sleeps } = createDeterministicQueue({ maxRetries: 2, baseDelayMs: 10, maxDelayMs: 5_000 })
    let calls = 0
    const queued = await queue.dispatch(
      () => {
        calls++
        return Promise.resolve(
          calls === 1
            ? new Response('too many requests\n', { status: 429, headers: { 'retry-after': '3' } })
            : Response.json({ ok: true }),
        )
      },
      { method: 'POST', url: MESSAGES_URL, retryable: true },
    )

    expect(calls).toBe(2)
    expect(sleeps).toEqual([3_000])
    expect(await queued.response.json()).toEqual({ ok: true })
    queued.release()
  })

  test('serializes requests until the active response releases its queue slot', async () => {
    const { queue } = createDeterministicQueue({ maxRetries: 0 })
    const order: string[] = []
    const first = await queue.dispatch(() => {
      order.push('first')
      return Promise.resolve(new Response('first'))
    }, { method: 'POST', url: MESSAGES_URL })

    const secondPromise = queue.dispatch(() => {
      order.push('second')
      return Promise.resolve(new Response('second'))
    }, { method: 'POST', url: MESSAGES_URL })

    await Promise.resolve()
    expect(order).toEqual(['first'])

    first.release()
    const second = await secondPromise
    expect(order).toEqual(['first', 'second'])
    second.release()
  })

  test('can update concurrency without replacing retry settings', async () => {
    const { queue } = createDeterministicQueue({ maxRetries: 0 })
    queue.updateOptions({ concurrency: 2 })

    const order: string[] = []
    const first = await queue.dispatch(() => {
      order.push('first')
      return Promise.resolve(new Response('first'))
    }, { method: 'POST', url: MESSAGES_URL })
    const second = await queue.dispatch(() => {
      order.push('second')
      return Promise.resolve(new Response('second'))
    }, { method: 'POST', url: MESSAGES_URL })

    expect(order).toEqual(['first', 'second'])
    first.release()
    second.release()
  })

  test.each([
    { name: 'falls back to default concurrency for NaN input', concurrency: Number.NaN, count: 32 },
    { name: 'falls back to default concurrency for Infinity input', concurrency: Number.POSITIVE_INFINITY, count: 1 },
  ])('$name', async ({ concurrency, count }) => {
    const queue = new UpstreamRequestQueue({ concurrency })
    let calls = 0
    const responses = []
    for (let i = 0; i < count; i++) {
      responses.push(await queue.dispatch(() => {
        calls++
        return okResponse()
      }, { url: 'https://test' }))
    }
    expect(calls).toBe(count)
    for (const r of responses) r.release()
  })

  test('rejects dispatch immediately when signal is already aborted', async () => {
    const queue = new UpstreamRequestQueue({ concurrency: 1 })
    const controller = new AbortController()
    controller.abort('cancelled')

    await expect(queue.dispatch(okResponse, { url: 'https://test' }, controller.signal)).rejects.toBe('cancelled')
  })

  test('aborts acquire wait when signal fires', async () => {
    const queue = new UpstreamRequestQueue({ concurrency: 1 })
    const first = await queue.dispatch(okResponse, { url: 'https://test' })

    const controller = new AbortController()
    let cancelledFetches = 0
    const blocked = queue.dispatch(() => {
      cancelledFetches++
      return Promise.resolve(new Response('should not run'))
    }, { url: 'https://test' }, controller.signal)

    await Promise.resolve()
    controller.abort('client disconnected')

    await expect(blocked).rejects.toBe('client disconnected')
    first.release()
    for (let i = 0; i < 5; i++)
      await Promise.resolve()
    expect(cancelledFetches).toBe(0)

    const next = await queue.dispatch(okResponse, { url: 'https://test' })
    expect(await next.response.text()).toBe('ok')
    next.release()
  })

  test('aborts backoff sleep when signal fires during retry wait', async () => {
    const sleepEntered = Promise.withResolvers<void>()
    let sleepResolve: (() => void) | undefined
    const queue = new UpstreamRequestQueue(
      { concurrency: 1, maxRetries: 3, baseDelayMs: 60_000, maxDelayMs: 60_000 },
      {
        sleep: () => {
          sleepEntered.resolve()
          return new Promise<void>((resolve) => {
            sleepResolve = resolve
          })
        },
        logger: { warn: () => {} },
      },
    )

    const controller = new AbortController()
    let calls = 0
    const dispatched = queue.dispatch(() => {
      calls++
      return Promise.resolve(new Response('rate limited', { status: 429 }))
    }, { url: 'https://test', retryable: true }, controller.signal)

    await sleepEntered.promise
    expect(calls).toBe(1)
    expect(sleepResolve).toBeDefined()

    controller.abort('timeout')
    await expect(dispatched).rejects.toBe('timeout')
  })

  test('dispatch works normally when signal is provided but not aborted', async () => {
    const queue = new UpstreamRequestQueue({ concurrency: 1 })
    const result = await queue.dispatch(okResponse, { url: 'https://test' }, new AbortController().signal)
    expect(await result.response.text()).toBe('ok')
    result.release()
  })

  test.each([
    { name: 'does not retry 429 when retryable is false', retryable: false, expectedCalls: 1, expectedStatus: 429 },
    { name: 'does not retry 429 when retryable is omitted (safe default)', retryable: undefined, expectedCalls: 1, expectedStatus: 429 },
    { name: 'retries 429 when retryable is true', retryable: true, expectedCalls: 2, expectedStatus: 200 },
  ])('$name', async ({ retryable, expectedCalls, expectedStatus }) => {
    const { queue } = createDeterministicQueue({ maxRetries: 5, baseDelayMs: 10, maxDelayMs: 5_000 })
    let calls = 0
    const queued = await queue.dispatch(
      () => {
        calls++
        return Promise.resolve(calls === 1 ? new Response('rate limited', { status: 429 }) : Response.json({ ok: true }))
      },
      { method: 'POST', url: MESSAGES_URL, ...(retryable !== undefined ? { retryable } : {}) },
    )

    expect(calls).toBe(expectedCalls)
    expect(queued.response.status).toBe(expectedStatus)
    if (expectedStatus === 200)
      expect(await queued.response.json()).toEqual({ ok: true })
    queued.release()
  })

  test('applies cooldown even when retryable is false', async () => {
    const timers: Array<{ callback: () => void, delay: number }> = []
    const { queue } = createDeterministicQueue(
      { maxRetries: 5, baseDelayMs: 2_000, maxDelayMs: 60_000 },
      {
        sleep: () => Promise.resolve(),
        setTimeout: ((callback: () => void, delay: number) => {
          timers.push({ callback, delay })
          return timers.length as unknown as ReturnType<typeof setTimeout>
        }) as typeof setTimeout,
      },
    )

    const queued = await queue.dispatch(
      () => Promise.resolve(new Response('rate limited', { status: 429, headers: { 'retry-after': '10' } })),
      { method: 'DELETE', url: 'https://api.githubcopilot.com/responses/resp_123', retryable: false },
    )
    expect(queued.response.status).toBe(429)

    let waiterCalls = 0
    void queue.dispatch(() => {
      waiterCalls++
      return okResponse()
    }, { method: 'GET', url: 'https://api.githubcopilot.com/models' })
    queued.release()
    await Promise.resolve()

    expect(waiterCalls).toBe(0)
    expect(timers.length).toBeGreaterThanOrEqual(1)
    expect(timers.at(-1)!.delay).toBeGreaterThan(0)
  })
})
