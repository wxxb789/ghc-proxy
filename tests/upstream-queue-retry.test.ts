import type { UpstreamRequestQueueOptions } from '~/clients/upstream-queue'

import { describe, expect, test } from 'bun:test'

import {
  LocalModelCooldownError,
  TerminalUpstreamRecoveryError,
  UpstreamRequestQueue,
} from '~/clients/upstream-queue'

type QueueDeps = NonNullable<ConstructorParameters<typeof UpstreamRequestQueue>[1]>

interface QueueHarnessOptions {
  queue?: Partial<UpstreamRequestQueueOptions>
  deps?: Partial<QueueDeps>
}

interface MockTimer {
  callback: () => void
  delay: number
  cleared: boolean
}

function createQueueHarness(opts: QueueHarnessOptions = {}) {
  let now = 1_000
  const sleeps: number[] = []
  const warnings: string[] = []
  const events: Array<Record<string, unknown>> = []
  const timers: Array<MockTimer> = []

  const queue = new UpstreamRequestQueue(
    { concurrency: 1, maxRetries: 3, baseDelayMs: 100, maxDelayMs: 5_000, ...opts.queue },
    {
      now: () => now,
      wallNow: () => 10_000,
      random: () => 1,
      sleep: (ms) => {
        sleeps.push(ms)
        now += ms
        return Promise.resolve()
      },
      logger: {
        warn: message => warnings.push(message),
        info: (_m, fields) => events.push(fields as unknown as Record<string, unknown>),
      },
      setTimeout: ((callback: () => void, delay: number) => {
        const timer: MockTimer = { callback, delay, cleared: false }
        timers.push(timer)
        return timer as unknown as ReturnType<typeof setTimeout>
      }) as typeof setTimeout,
      clearTimeout: ((timer: ReturnType<typeof setTimeout>) => {
        (timer as unknown as MockTimer).cleared = true
      }) as typeof clearTimeout,
      ...opts.deps,
    },
  )

  return {
    queue,
    sleeps,
    warnings,
    events,
    timers,
    setNow: (value: number) => { now = value },
    advance(ms: number) {
      now += ms
      timers.at(-1)?.callback()
    },
  }
}

const ctx = { method: 'POST', url: 'https://api.githubcopilot.com/v1/messages', retryable: true } as const
const ok = () => Promise.resolve(new Response('ok'))

async function flushMicrotasks(count = 5) {
  for (let i = 0; i < count; i++)
    await Promise.resolve()
}

describe('UpstreamRequestQueue transient status retries', () => {
  test('retries 529 then returns the successful response', async () => {
    const { queue, sleeps } = createQueueHarness()
    let calls = 0
    const queued = await queue.dispatch(() => {
      calls++
      return Promise.resolve(calls === 1 ? new Response('overloaded', { status: 529 }) : Response.json({ ok: true }))
    }, ctx)

    expect(calls).toBe(2)
    expect(sleeps).toEqual([100])
    expect(queued.response.status).toBe(200)
    expect(await queued.response.json()).toEqual({ ok: true })
    queued.release()
  })

  test.each([408, 500, 502, 503, 504, 529] as const)('retries upstream %d', async (status) => {
    const { queue } = createQueueHarness()
    let calls = 0
    const queued = await queue.dispatch(() => {
      calls++
      return Promise.resolve(calls === 1 ? new Response('transient', { status }) : Response.json({ ok: true }))
    }, ctx)
    expect(calls).toBe(2)
    expect(queued.response.status).toBe(200)
    queued.release()
  })

  test.each([400, 401, 403, 404, 422] as const)('does not retry upstream %d', async (status) => {
    const { queue, sleeps } = createQueueHarness()
    let calls = 0
    const queued = await queue.dispatch(() => {
      calls++
      return Promise.resolve(new Response('nope', { status }))
    }, ctx)
    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
    expect(queued.response.status).toBe(status)
    queued.release()
  })

  test('does not retry 529 when retryable is false', async () => {
    const { queue, sleeps } = createQueueHarness()
    let calls = 0
    const queued = await queue.dispatch(() => {
      calls++
      return Promise.resolve(new Response('overloaded', { status: 529 }))
    }, { ...ctx, retryable: false })
    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
    expect(queued.response.status).toBe(529)
    queued.release()
  })

  test('returns the last response when the retry budget is exhausted', async () => {
    const { queue, sleeps } = createQueueHarness({ queue: { maxRetries: 2 } })
    let calls = 0
    const queued = await queue.dispatch(() => {
      calls++
      return Promise.resolve(new Response('overloaded', { status: 529 }))
    }, ctx)
    expect(calls).toBe(3)
    expect(sleeps).toEqual([100, 200])
    expect(queued.response.status).toBe(529)
    expect(await queued.response.text()).toBe('overloaded')
    queued.release()
  })

  test('prefers Retry-After over exponential backoff', async () => {
    const { queue, sleeps } = createQueueHarness({ queue: { baseDelayMs: 10_000 } })
    let calls = 0
    const queued = await queue.dispatch(() => {
      calls++
      return Promise.resolve(calls === 1 ? new Response('unavailable', { status: 503, headers: { 'retry-after': '3' } }) : Response.json({ ok: true }))
    }, ctx)
    expect(sleeps).toEqual([3_000])
    queued.release()
  })

  test.each([
    [502, 'Upstream 502;'],
    [429, 'Upstream rate limited (429);'],
    [529, 'Upstream overloaded (529);'],
  ] as const)('labels upstream %i as %s', async (status, prefix) => {
    const { queue, warnings } = createQueueHarness()
    let calls = 0
    const queued = await queue.dispatch(() => {
      calls++
      return Promise.resolve(calls === 1 ? new Response('retryable', { status }) : Response.json({ ok: true }))
    }, ctx)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toStartWith(prefix)
    queued.release()
  })
})

describe('UpstreamRequestQueue capacity cooldown scope', () => {
  test.each([
    { name: '429 applies an account cooldown', queueOpts: {}, status: 429, headers: { 'retry-after': '4' }, retryable: false as const, firstModel: 'model-a', secondModel: 'model-b', expectedCalls: 1, expectNoSleep: true },
    { name: 'applies a cooldown when the retry budget is exhausted', queueOpts: { maxRetries: 1, baseDelayMs: 5_000, maxDelayMs: 60_000 }, status: 529, headers: undefined, retryable: true as const, firstModel: 'model-a', secondModel: 'model-a', expectedCalls: 2, expectNoSleep: false },
    { name: 'applies a cooldown for a capacity limit when maxRetries is 0', queueOpts: { maxRetries: 0 }, status: 429, headers: { 'retry-after': '6' }, retryable: true as const, firstModel: undefined, secondModel: 'model-b', expectedCalls: 1, expectNoSleep: true },
  ])('$name', async ({ queueOpts, status, headers, retryable, firstModel, secondModel, expectedCalls, expectNoSleep }) => {
    const { queue, timers, sleeps } = createQueueHarness({ queue: queueOpts })
    let calls = 0
    const queued = await queue.dispatch(
      () => {
        calls++
        return Promise.resolve(new Response('limited', { status, headers }))
      },
      { ...ctx, retryable, ...(firstModel ? { effectiveModel: firstModel } : {}) },
    )
    expect(calls).toBe(expectedCalls)
    if (expectNoSleep)
      expect(sleeps).toEqual([])
    expect(queued.response.status).toBe(status)

    let waiterCalls = 0
    void queue.dispatch(() => {
      waiterCalls++
      return ok()
    }, { ...ctx, retryable: false, effectiveModel: secondModel })
    queued.release()
    await Promise.resolve()

    expect(waiterCalls).toBe(0)
    expect(timers.some(t => t.delay > 0)).toBe(true)
  })

  test('502 backs off this request without stalling the queue', async () => {
    const { queue, sleeps } = createQueueHarness()
    let calls = 0
    const queued = await queue.dispatch(() => {
      calls++
      return Promise.resolve(calls === 1 ? new Response('bad gateway', { status: 502 }) : Response.json({ ok: true }))
    }, ctx)
    queued.release()

    let unrelatedCalls = 0
    const unrelated = await queue.dispatch(() => {
      unrelatedCalls++
      return ok()
    }, { ...ctx, retryable: false })
    expect(sleeps).toEqual([100])
    expect(unrelatedCalls).toBe(1)
    unrelated.release()
  })

  test('arms the cooldown before releasing the lease', async () => {
    const sleepEntered = Promise.withResolvers<void>()
    const queue = new UpstreamRequestQueue(
      { concurrency: 1, maxRetries: 2, baseDelayMs: 5_000, maxDelayMs: 60_000 },
      {
        sleep: () => {
          sleepEntered.resolve()
          return new Promise<void>(() => {})
        },
        random: () => 1,
        logger: { warn: () => {} },
      },
    )
    let waiterCalls = 0
    void queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529 })), { ...ctx, effectiveModel: 'model-a' })
    void queue.dispatch(() => {
      waiterCalls++
      return ok()
    }, { ...ctx, effectiveModel: 'model-a' })

    await sleepEntered.promise
    await flushMicrotasks()
    expect(waiterCalls).toBe(0)
  })
})

describe('UpstreamRequestQueue abort during backoff', () => {
  test('clears backoff timers and releases the lease when aborted', async () => {
    const { queue, timers, events } = createQueueHarness({
      queue: { maxRetries: 3, baseDelayMs: 60_000, maxDelayMs: 60_000 },
      deps: { sleep: undefined },
    })
    const controller = new AbortController()
    const dispatched = queue.dispatch(() => Promise.resolve(new Response('bad gateway', { status: 502 })), ctx, controller.signal)

    for (let i = 0; i < 20 && timers.length < 2; i++)
      await Promise.resolve()
    expect(timers).toHaveLength(2)

    controller.abort('client gone')
    await expect(dispatched).rejects.toBe('client gone')
    expect(timers.every(t => t.cleared)).toBe(true)
    expect(events.filter(e => e.decision === 'cancelled')).toHaveLength(1)
    expect(events.filter(e => e.decision === 'deadline-exceeded')).toHaveLength(0)

    const next = await queue.dispatch(ok, { ...ctx, retryable: false })
    expect(await next.response.text()).toBe('ok')
    next.release()
  })

  test('classifies a proxy timeout separately from caller cancellation', async () => {
    const { queue, events } = createQueueHarness({ queue: { maxRetries: 0 } })
    const caller = new AbortController()
    const proxyTimeout = new AbortController()
    const timeoutReason = new DOMException('Upstream timeout', 'TimeoutError')
    const dispatched = queue.dispatch(
      signal => new Promise<Response>((_res, rej) => signal!.addEventListener('abort', () => rej(signal!.reason), { once: true })),
      { ...ctx, recovery: { requestId: 'proxy-timeout', callerSignal: caller.signal, retryCount: 0 } },
      AbortSignal.any([caller.signal, proxyTimeout.signal]),
    )

    await Promise.resolve()
    proxyTimeout.abort(timeoutReason)

    await expect(dispatched).rejects.toBe(timeoutReason)
    expect(caller.signal.aborted).toBe(false)
    expect(events.filter(e => e.decision === 'cancelled')).toHaveLength(0)
    expect(events.filter(e => e.decision === 'deadline-exceeded')).toEqual([expect.objectContaining({ event: 'budget', status: 504 })])
  })
})

describe('UpstreamRequestQueue scoped cooldown scheduling', () => {
  const scoped = (maxQueueDepth = 10, concurrency = 1) => createQueueHarness({
    queue: { concurrency, maxRetries: 0, baseDelayMs: 100, maxDelayMs: 100, maxQueueDepth },
    deps: { sleep: () => Promise.resolve() },
  })

  test('model 529 parks the same model while an unrelated model uses the free slot', async () => {
    const { queue } = scoped()
    ;(await queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '10' } })), { ...ctx, effectiveModel: 'model-a' })).release()

    const order: string[] = []
    void queue.dispatch(() => {
      order.push('a')
      return Promise.resolve(new Response('a'))
    }, { ...ctx, retryable: false, effectiveModel: 'model-a' })
    const modelB = await queue.dispatch(() => {
      order.push('b')
      return Promise.resolve(new Response('b'))
    }, { ...ctx, retryable: false, effectiveModel: 'model-b' })
    expect(order).toEqual(['b'])
    modelB.release()
  })

  test('wakes only the free slots in FIFO order when a model cooldown expires', async () => {
    const { queue, advance } = scoped(10, 2)
    ;(await queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '10' } })), { ...ctx, retryable: false, effectiveModel: 'model-a' })).release()

    const order: string[] = []
    const pending = ['first', 'second', 'third'].map(name => queue.dispatch(() => {
      order.push(name)
      return Promise.resolve(new Response(name))
    }, { ...ctx, retryable: false, effectiveModel: 'model-a' }))

    advance(10_000)
    await flushMicrotasks()
    expect(order).toEqual(['first', 'second'])

    ;(await pending[0]!).release()
    const second = await pending[1]!
    const third = await pending[2]!
    expect(order).toEqual(['first', 'second', 'third'])
    second.release()
    third.release()
  })

  test('model-less 529 remains request-scoped', async () => {
    const { queue } = scoped()
    ;(await queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '10' } })), ctx)).release()

    let dispatched = false
    const unrelated = await queue.dispatch(() => {
      dispatched = true
      return ok()
    }, { ...ctx, retryable: false, effectiveModel: 'model-b' })
    expect(dispatched).toBe(true)
    unrelated.release()
  })

  test('eligible request bypasses cooled waiters that fill pending depth when a slot is free', async () => {
    const { queue } = scoped(1)
    ;(await queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '10' } })), { ...ctx, effectiveModel: 'model-a' })).release()
    void queue.dispatch(() => Promise.resolve(new Response('a')), { ...ctx, retryable: false, effectiveModel: 'model-a' })
    const modelB = await queue.dispatch(() => Promise.resolve(new Response('b')), { ...ctx, retryable: false, effectiveModel: 'model-b' })
    expect(await modelB.response.text()).toBe('b')
    modelB.release()
  })

  test('slices a cooldown beyond the JavaScript timer range without shortening its deadline', async () => {
    const { queue, timers } = scoped()
    const sourceRes = Promise.withResolvers<Response>()
    const sourcePromise = queue.dispatch(() => sourceRes.promise, { ...ctx, retryable: false })
    void queue.dispatch(() => Promise.resolve(new Response('too early')), { ...ctx, retryable: false })
    await flushMicrotasks()

    sourceRes.resolve(new Response('limited', { status: 429, headers: { 'retry-after': '2147484' } }))
    ;(await sourcePromise).release()
    expect(timers.at(-1)?.delay).toBe(2_147_483_647)
  })

  test('keeps oversized Retry-After telemetry from leaking a queue slot', async () => {
    const { queue } = scoped()
    const source = await queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '9999999999999999' } })), { ...ctx, retryable: false, effectiveModel: 'model-a' })
    expect(source.response.status).toBe(529)
    source.release()

    const unrelated = await queue.dispatch(ok, { ...ctx, retryable: false, effectiveModel: 'model-b' })
    expect(await unrelated.response.text()).toBe('ok')
    unrelated.release()
  })

  test('updates a shared cooldown wake incrementally at maximum pending depth', async () => {
    const { queue } = scoped(1_000)
    ;(await queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '10' } })), { ...ctx, retryable: false, effectiveModel: 'model-a' })).release()

    const internals = queue as unknown as { getActiveCooldown: (effectiveModel?: string) => unknown }
    const getActiveCooldown = internals.getActiveCooldown.bind(queue)
    let checks = 0
    internals.getActiveCooldown = (m) => {
      checks++
      return getActiveCooldown(m)
    }

    const controllers: AbortController[] = []
    for (let i = 0; i < 1_000; i++)
      controllers.push(new AbortController())
    const pending = controllers.map(c => queue.dispatch(() => Promise.resolve(new Response('too early')), { ...ctx, retryable: false, effectiveModel: 'model-a' }, c.signal))
    for (const p of pending) void p.catch(() => {})

    const enqueueChecks = checks
    expect(enqueueChecks).toBeLessThan(5_000)
    for (const c of controllers) c.abort('cancelled')
    await Promise.allSettled(pending)
    expect(checks - enqueueChecks).toBeLessThan(1_000)
  })
})

describe('UpstreamRequestQueue bounded recovery', () => {
  const recoveryHarness = (opts: { maxRetries?: number, recoveryBudgetMs?: number, random?: () => number } = {}) => createQueueHarness({
    queue: { maxRetries: opts.maxRetries, baseDelayMs: 100, maxDelayMs: 500, recoveryBudgetMs: opts.recoveryBudgetMs ?? 1_000 },
    deps: { random: opts.random ?? (() => 1) },
  })

  test('defaults to one retry and caps configured retries at two', async () => {
    for (const [maxRetries, expectedCalls] of [[undefined, 2], [99, 3]] as const) {
      const { queue } = recoveryHarness({ maxRetries })
      let calls = 0
      const result = await queue.dispatch(() => {
        calls++
        return Promise.resolve(new Response('overloaded', { status: 529 }))
      }, { ...ctx, retryable: 'capacity' })
      expect(calls).toBe(expectedCalls)
      expect(result.response.status).toBe(529)
      result.release()
    }
  })

  test.each([
    { name: 'emits one terminal decision after a recovered retry', maxRetries: 1, mode: 'recover' as const, expectedDecision: 'recovered' },
    { name: 'emits one terminal decision when connection retries are exhausted', maxRetries: 0, mode: 'dns' as const, expectedDecision: 'retry-exhausted' },
    { name: 'emits one terminal decision when capacity retries are exhausted', maxRetries: 0, mode: 'capacity' as const, expectedDecision: 'retry-limit' },
  ])('$name', async ({ maxRetries, mode, expectedDecision }) => {
    const { queue, events } = recoveryHarness({ maxRetries, random: () => 0 })
    let calls = 0
    if (mode === 'dns') {
      const err = Object.assign(new Error('dns unavailable'), { code: 'ENOTFOUND' })
      await expect(queue.dispatch(() => Promise.reject(err), { ...ctx, retryable: 'capacity' })).rejects.toBe(err)
    }
    else {
      const result = await queue.dispatch(() => {
        calls++
        return Promise.resolve(mode === 'recover' && calls === 2 ? new Response('ok') : new Response('overloaded', { status: 529 }))
      }, { ...ctx, retryable: 'capacity', effectiveModel: 'model-a' })
      result.release()
    }
    expect(events.filter(e => e.decision === expectedDecision)).toHaveLength(1)
  })

  test('deduplicates terminal decisions across dispatches sharing one recovery', async () => {
    const { queue, events } = recoveryHarness({ maxRetries: 0 })
    const recovery = { requestId: 'shared-recovery', retryCount: 0 }
    ;(await queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529 })), { ...ctx, retryable: 'capacity', effectiveModel: 'model-a', recovery })).release()
    ;(await queue.dispatch(ok, { ...ctx, retryable: false, effectiveModel: 'model-b', recovery, fallbackAttempt: true })).release()

    const terminals = events.filter(e => e.decision === 'retry-limit' || e.decision === 'recovered')
    expect(terminals).toHaveLength(1)
    expect(terminals[0]?.decision).toBe('retry-limit')
  })

  test('surfaces a fallback fetch deadline as 504 without source retry metadata', async () => {
    const { queue, timers, events, setNow } = recoveryHarness({ maxRetries: 0 })
    const recovery = { requestId: 'fallback-timeout', retryCount: 1, retryLimit: 1, startedAtMonotonicMs: 1_000, deadlineMonotonicMs: 2_000, sourceModel: 'source', publicError: { status: 529, retryAfter: '9' } }
    const dispatched = queue.dispatch(
      signal => new Promise<Response>((_r, rej) => signal!.addEventListener('abort', () => rej(signal!.reason), { once: true })),
      { ...ctx, retryable: 'capacity', effectiveModel: 'target', recovery, fallbackAttempt: true },
    )
    for (let i = 0; i < 20 && timers.length === 0; i++)
      await Promise.resolve()
    setNow(2_000)
    timers[0]!.callback()

    const error = await dispatched.then(() => undefined, e => e)
    expect(error).toMatchObject({ status: 504 })
    expect((error as { headers: Headers }).headers.get('retry-after')).toBeNull()
    expect(events.filter(e => e.decision === 'deadline-exceeded')).toHaveLength(1)
  })

  test('does not shorten a server minimum that exceeds the recovery budget', async () => {
    const { queue, sleeps } = recoveryHarness({ maxRetries: 2, recoveryBudgetMs: 1_000 })
    let calls = 0
    const result = await queue.dispatch(() => {
      calls++
      return Promise.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '2' } }))
    }, { ...ctx, retryable: 'capacity', effectiveModel: 'model-a' })
    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
    expect(result.response.headers.get('retry-after')).toBe('2')
    result.release()

    let earlyRetry = false
    await expect(queue.dispatch(() => {
      earlyRetry = true
      return Promise.resolve(new Response('too early'))
    }, { ...ctx, retryable: false, effectiveModel: 'model-a' })).rejects.toBeInstanceOf(TerminalUpstreamRecoveryError)
    expect(earlyRetry).toBe(false)
  })

  test('cancels a private retry response body before the next fetch', async () => {
    const { queue } = recoveryHarness({ maxRetries: 1, random: () => 0 })
    let cancelled = false
    let calls = 0
    const result = await queue.dispatch(() => {
      calls++
      return Promise.resolve(calls === 1
        ? new Response(new ReadableStream({
            cancel() {
              cancelled = true
            },
          }), { status: 529 })
        : new Response('ok'))
    }, { ...ctx, retryable: 'capacity' })
    expect(cancelled).toBe(true)
    expect(calls).toBe(2)
    result.release()
  })

  test('does not let a pending body cancellation escape the recovery budget', async () => {
    const { queue } = recoveryHarness({ maxRetries: 1, random: () => 0 })
    const cancellation = Promise.withResolvers<void>()
    let calls = 0
    const dispatched = queue.dispatch(() => {
      calls++
      return Promise.resolve(calls === 1 ? new Response(new ReadableStream({ cancel: () => cancellation.promise }), { status: 529 }) : new Response('ok'))
    }, { ...ctx, retryable: 'capacity' })

    for (let i = 0; i < 20; i++) {
      if (calls >= 2)
        break
      await Promise.resolve()
    }
    const callsBeforeSettle = calls
    cancellation.resolve()
    ;(await dispatched).release()
    expect(callsBeforeSettle).toBe(2)
  })

  test.each(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ConnectionRefused'])('retries measured pre-connection failure %s once', async (code) => {
    const { queue } = recoveryHarness({ maxRetries: 1, random: () => 0 })
    let calls = 0
    const result = await queue.dispatch(() => {
      calls++
      return calls === 1 ? Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })) : ok()
    }, { ...ctx, retryable: 'capacity' })
    expect(calls).toBe(2)
    result.release()
  })

  test.each([
    ['caller abort shape', new DOMException('aborted', 'AbortError')],
    ['timeout', Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })],
    ['reset', Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
    ['TLS', Object.assign(new Error('certificate'), { code: 'CERT_HAS_EXPIRED' })],
    ['generic TypeError', new TypeError('fetch failed')],
  ])('does not retry excluded connection failure %s', async (_name, error) => {
    const { queue } = recoveryHarness({ maxRetries: 1 })
    let calls = 0
    await expect(queue.dispatch(() => {
      calls++
      return Promise.reject(error)
    }, { ...ctx, retryable: 'capacity' })).rejects.toBe(error)
    expect(calls).toBe(1)
  })

  test('preserves the causal connection error when retry reacquisition exhausts the budget', async () => {
    const backoff = Promise.withResolvers<void>()
    const sleepEntered = Promise.withResolvers<void>()
    const { queue, timers, setNow } = createQueueHarness({
      queue: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 1, recoveryBudgetMs: 1_000 },
      deps: {
        random: () => 0,
        sleep: () => {
          sleepEntered.resolve()
          return backoff.promise
        },
      },
    })
    const originalError = Object.assign(new Error('dns unavailable'), { code: 'ENOTFOUND' })
    const retried = queue.dispatch(() => Promise.reject(originalError), { ...ctx, retryable: 'capacity' })

    await sleepEntered.promise
    const blocker = await queue.dispatch(() => Promise.resolve(new Response('busy')), { ...ctx, retryable: false })
    backoff.resolve()
    for (let i = 0; i < 20 && !(timers.length >= 2 && timers[0]!.cleared); i++)
      await Promise.resolve()

    setNow(2_000)
    timers.findLast(t => !t.cleared)!.callback()
    await expect(retried).rejects.toBe(originalError)
    blocker.release()
  })

  test('aborts a recovery fetch at the queue-owned deadline and surfaces the prior 529', async () => {
    const { queue, timers } = recoveryHarness({ maxRetries: 1, random: () => 0 })
    const secondFetch = Promise.withResolvers<void>()
    let calls = 0
    const dispatched = queue.dispatch((signal) => {
      calls++
      if (calls === 1)
        return Promise.resolve(new Response('overloaded', { status: 529 }))
      secondFetch.resolve()
      return new Promise<Response>((_r, rej) => signal!.addEventListener('abort', () => rej(signal!.reason), { once: true }))
    }, { ...ctx, retryable: 'capacity', effectiveModel: 'model-a' })

    await secondFetch.promise
    expect(calls).toBe(2)
    timers.at(-1)!.callback()
    await expect(dispatched).rejects.toBeInstanceOf(TerminalUpstreamRecoveryError)
  })

  test('keeps caller cancellation linked after a retry Response commits', async () => {
    const { queue } = recoveryHarness({ maxRetries: 1, random: () => 0 })
    const controller = new AbortController()
    let calls = 0
    let committedSignal: AbortSignal | undefined
    const result = await queue.dispatch((signal) => {
      calls++
      if (calls === 1)
        return Promise.resolve(new Response('overloaded', { status: 529 }))
      committedSignal = signal
      return ok()
    }, { ...ctx, retryable: 'capacity' }, controller.signal)

    expect(committedSignal?.aborted).toBe(false)
    controller.abort('caller gone')
    expect(committedSignal?.aborted).toBe(true)
    result.release()
  })

  test('offers a pre-existing model cooldown as a one-shot typed handoff', async () => {
    const { queue } = recoveryHarness({ maxRetries: 0 })
    ;(await queue.dispatch(() => Promise.resolve(new Response('overloaded', { status: 529, headers: { 'retry-after': '2' } })), { ...ctx, retryable: false, effectiveModel: 'model-a' })).release()

    const recovery = { requestId: 'request-1', retryCount: 0 }
    const error = await queue.dispatch(() => Promise.resolve(new Response('too early')), { ...ctx, retryable: 'capacity', effectiveModel: 'model-a', recovery, offerLocalModelCooldown: true }).then(() => undefined, e => e)

    expect(error).toBeInstanceOf(LocalModelCooldownError)
    expect(recovery).toMatchObject({ retryCount: 0, sourceModel: 'model-a', cooldown: { scope: 'model', effectiveModel: 'model-a' } })
    expect((error as LocalModelCooldownError).claimFallback()).toBe(true)
    expect((error as LocalModelCooldownError).claimFallback()).toBe(false)
  })
})
