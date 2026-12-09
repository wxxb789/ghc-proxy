import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import consola from 'consola'

import { HTTPError } from '~/lib/error'
import { RateLimiter } from '~/state/rate-limiter'

describe('RateLimiter', () => {
  let limiter: RateLimiter
  let waitCalls: number[]
  let originalWarn: typeof consola.warn

  beforeEach(() => {
    waitCalls = []
    limiter = new RateLimiter((ms) => {
      waitCalls.push(ms)
      return Promise.resolve()
    })
    originalWarn = consola.warn
    consola.warn = ((..._args: unknown[]) => {}) as typeof consola.warn
  })

  afterEach(() => {
    consola.warn = originalWarn
  })

  test('does not restrict requests without a configured interval', async () => {
    await limiter.acquire(undefined, false)
    await limiter.acquire(undefined, false)
    await limiter.acquire(undefined, true)

    expect(waitCalls).toEqual([])
  })

  test('rejects a request inside the interval when wait mode is off', async () => {
    await limiter.acquire(3600, false)

    const rejection = await limiter.acquire(3600, false).catch((caught: unknown) => caught)

    expect(rejection).toBeInstanceOf(HTTPError)
    expect(rejection).toMatchObject({
      status: 429,
      body: {
        error: {
          message: 'Rate limit exceeded',
          type: 'rate_limit_error',
        },
      },
    })
    expect(waitCalls).toEqual([])
  })

  test('reset() releases the occupied slot', async () => {
    await limiter.acquire(3600, false)
    await expect(limiter.acquire(3600, false)).rejects.toBeInstanceOf(HTTPError)

    limiter.reset()

    await limiter.acquire(3600, false)
  })

  test('wait mode claims the occupied slot and sleeps for the remaining time', async () => {
    // The injected wait never sleeps, so a wide interval keeps the slot
    // occupied no matter how long the test process stalls.
    const intervalSeconds = 3600
    await limiter.acquire(intervalSeconds, false)

    await limiter.acquire(intervalSeconds, true)

    expect(waitCalls).toHaveLength(1)
    expect(waitCalls[0]).toBeGreaterThan(0)
    expect(waitCalls[0]).toBeLessThanOrEqual(intervalSeconds * 1000)
  })

  test('concurrent waiters claim distinct slots instead of sleeping the same span', async () => {
    const intervalSeconds = 3600
    const intervalMs = intervalSeconds * 1000
    await limiter.acquire(intervalSeconds, false)

    await Promise.all([
      limiter.acquire(intervalSeconds, true),
      limiter.acquire(intervalSeconds, true),
      limiter.acquire(intervalSeconds, true),
    ])

    expect(waitCalls).toHaveLength(3)
    expect(waitCalls[0]).toBeGreaterThan(0)
    expect(waitCalls[1] - waitCalls[0]).toBeGreaterThanOrEqual(intervalMs * 0.8)
    expect(waitCalls[2] - waitCalls[1]).toBeGreaterThanOrEqual(intervalMs * 0.8)
  })
})
