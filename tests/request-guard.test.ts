import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Elysia } from 'elysia'

import { HTTPError } from '~/lib/error'
import { requestGuardPlugin } from '~/routes/middleware/request-guard'
import { toErrorResponse } from '~/server'
import { authStore, rateLimiter } from '~/state'

function createGuardApp() {
  return new Elysia()
    .error({ HTTP: HTTPError })
    .onError(({ code, error, request }) => toErrorResponse({ code, error, request }))
    .use(requestGuardPlugin)
    .get('/guarded', () => 'guarded', { guarded: true })
    .get('/guarded-off', () => 'off', { guarded: false })
    .get('/unguarded', () => 'open')
}

describe('request guard plugin', () => {
  let originalRateLimitSeconds: typeof authStore.rateLimitSeconds
  let originalRateLimitWait: typeof authStore.rateLimitWait

  beforeEach(() => {
    originalRateLimitSeconds = authStore.rateLimitSeconds
    originalRateLimitWait = authStore.rateLimitWait
    rateLimiter.reset()
  })

  afterEach(() => {
    authStore.rateLimitSeconds = originalRateLimitSeconds
    authStore.rateLimitWait = originalRateLimitWait
    rateLimiter.reset()
  })

  test('applies the rate limiter to a guarded route', async () => {
    const app = createGuardApp()
    authStore.rateLimitSeconds = 3600
    authStore.rateLimitWait = false

    const first = await app.handle(new Request('http://localhost/guarded'))
    const second = await app.handle(new Request('http://localhost/guarded'))

    expect(first.status).toBe(200)
    expect(await first.text()).toBe('guarded')
    expect(second.status).toBe(429)
    expect(await second.json()).toEqual({
      error: {
        message: 'Rate limit exceeded',
        type: 'rate_limit_error',
      },
    })
  })

  test('skips guarded:false and unguarded routes', async () => {
    const app = createGuardApp()
    authStore.rateLimitSeconds = 3600
    authStore.rateLimitWait = false

    for (const path of ['/guarded-off', '/unguarded']) {
      expect((await app.handle(new Request(`http://localhost${path}`))).status).toBe(200)
    }
  })

  test('waits for an occupied slot when wait mode is on', async () => {
    const app = createGuardApp()
    // Compile the handlers first so the measured request does not include it.
    expect((await app.handle(new Request('http://localhost/unguarded'))).status).toBe(200)

    const intervalSeconds = 0.1
    authStore.rateLimitSeconds = intervalSeconds
    authStore.rateLimitWait = true

    const claimedAt = Date.now()
    await rateLimiter.acquire(intervalSeconds, false)

    const waited = await app.handle(new Request('http://localhost/guarded'))

    expect(waited.status).toBe(200)
    expect(await waited.text()).toBe('guarded')
    expect(Date.now() - claimedAt).toBeGreaterThanOrEqual(intervalSeconds * 1000 / 2)
  })
})
