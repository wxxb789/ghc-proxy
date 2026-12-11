import type { StateSnapshot } from './helpers'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { listenRuntimeServer } from '~/lib/server-runtime'
import { createServer } from '~/server'
import { authStore, runtimeStore } from '~/state'
import {
  restoreStateSnapshot,
  saveStateSnapshot,
  setupDefaultTestState,
} from './helpers'

let snapshot: StateSnapshot

beforeEach(() => {
  snapshot = saveStateSnapshot()
  setupDefaultTestState()
  runtimeStore.requests.reset()
})

afterEach(() => {
  runtimeStore.requests.reset()
  restoreStateSnapshot(snapshot)
})

/** A live srvx request: the runtime resolved the peer address. */
function liveRequest(url: string, ip?: string): Request {
  return Object.assign(new Request(url), { runtime: { name: 'node' }, ip })
}

describe('CORS policy and credential endpoints', () => {
  test('does not reflect a foreign Origin on /token and never advertises credentials', async () => {
    authStore.copilotToken = 'ghu_secret_copilot_token'
    const response = await createServer().handle(new Request('http://localhost/token', {
      headers: { origin: 'https://evil.example' },
    }))

    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
    expect(response.headers.get('access-control-allow-credentials')).toBeNull()
  })

  test('refuses a non-loopback peer on /token and /usage', async () => {
    const server = createServer()
    for (const pathname of ['/token', '/usage']) {
      const response = await server.handle(liveRequest(`http://localhost${pathname}`, '192.168.1.20'))
      expect(response.status).toBe(403)
    }
  })

  test('refuses a live peer whose address the runtime could not resolve', async () => {
    const response = await createServer().handle(liveRequest('http://localhost/token'))
    expect(response.status).toBe(403)
  })

  test('serves /token to a loopback peer', async () => {
    authStore.copilotToken = 'ghu_loopback'
    const response = await createServer().handle(liveRequest('http://localhost/token', '127.0.0.1'))
    expect(response.status).toBe(200)
  })

  test('keeps the loopback guard scoped to /token and /usage', async () => {
    const request = Object.assign(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'missing-model',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }), { runtime: { name: 'node' }, ip: '192.168.1.20' })

    const response = await createServer().handle(request)
    expect(response.status).not.toBe(403)
  })

  test('answers CORS preflights for public routes without granting foreign origins', async () => {
    const server = createServer()
    const preflight = (origin: string) => server.handle(new Request('http://localhost/v1/messages', {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, authorization',
      },
    }))

    const foreign = await preflight('https://evil.example')
    expect(foreign.status).toBe(204)
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull()

    const loopback = await preflight('http://127.0.0.1:3000')
    expect(loopback.status).toBe(204)
    expect(loopback.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3000')
    expect(loopback.headers.get('access-control-allow-credentials')).toBeNull()
  })

  test('does not grant CORS on the Dashboard, /token, or /usage preflights', async () => {
    const server = createServer()
    for (const pathname of ['/dashboard', '/dashboard/api/overview', '/token', '/usage']) {
      const response = await server.handle(new Request(`http://localhost${pathname}`, {
        method: 'OPTIONS',
        headers: { 'origin': 'https://evil.example', 'access-control-request-method': 'GET' },
      }))

      expect(response.headers.get('access-control-allow-origin')).toBeNull()
      expect(response.status).not.toBe(204)
    }
  })

  test('leaves no active request behind for CORS preflights', async () => {
    const server = createServer()
    for (const pathname of ['/v1/chat/completions', '/v1/messages']) {
      const response = await server.handle(new Request(`http://localhost${pathname}`, {
        method: 'OPTIONS',
        headers: {
          'origin': 'http://localhost:5173',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      }))
      expect(response.status).toBe(204)
    }

    expect(runtimeStore.requests.snapshot().active).toEqual([])
    expect(runtimeStore.requests.snapshot().totals.started).toBe(0)
  })

  test('a live listener does not grant the token endpoint or Dashboard preflights to a foreign origin', async () => {
    authStore.copilotToken = 'ghu_secret_copilot_token'
    const listener = await listenRuntimeServer(createServer(), { hostname: '127.0.0.1', port: 0 })
    try {
      const token = await fetch(`http://127.0.0.1:${listener.port}/token`, {
        headers: { origin: 'https://evil.example' },
      })
      expect(token.status).toBe(200)
      expect(await token.json()).toEqual({ token: 'ghu_secret_copilot_token' })
      expect(token.headers.get('access-control-allow-origin')).toBeNull()
      expect(token.headers.get('access-control-allow-credentials')).toBeNull()

      const preflight = await fetch(`http://127.0.0.1:${listener.port}/dashboard`, {
        method: 'OPTIONS',
        headers: { 'origin': 'https://evil.example', 'access-control-request-method': 'POST' },
      })
      expect(preflight.status).not.toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull()
    }
    finally {
      await listener.close(true)
    }
  })
})

describe('Dashboard CSRF guard', () => {
  test('rejects the 0.0.0.0 hostname bypass', async () => {
    const response = await createServer().handle(new Request('http://0.0.0.0/dashboard'))
    expect(response.status).toBe(403)
  })

  test('rejects a cross-site Sec-Fetch-Site and accepts same-origin regardless of casing', async () => {
    const server = createServer()
    const crossSite = await server.handle(new Request('http://localhost/dashboard/api/overview', {
      headers: { 'sec-fetch-site': 'Cross-Site' },
    }))
    expect(crossSite.status).toBe(403)

    const sameOrigin = await server.handle(new Request('http://localhost/dashboard/api/overview', {
      headers: { 'sec-fetch-site': ' Same-Origin ' },
    }))
    expect(sameOrigin.status).toBe(200)
  })

  test('requires application/json for Dashboard API routes that parse JSON bodies', async () => {
    const server = createServer()
    const body = JSON.stringify({ hostname: 'personal.localhost' })
    const plainText = await server.handle(new Request('http://localhost/dashboard/api/accounts/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body,
    }))
    expect(plainText.status).toBe(403)

    const withCharset = await server.handle(new Request('http://localhost/dashboard/api/accounts/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body,
    }))
    expect(withCharset.status).not.toBe(403)
  })

  test('keeps bodyless Dashboard mutations working without a content type', async () => {
    const server = createServer()
    const refresh = await server.handle(new Request('http://localhost/dashboard/api/refresh', {
      method: 'POST',
    }))
    expect(refresh.status).not.toBe(403)

    const removal = await server.handle(new Request('http://localhost/dashboard/api/accounts/work', {
      method: 'DELETE',
    }))
    expect(removal.status).not.toBe(403)
  })

  test('rejects a non-JSON content type on bodyless Dashboard mutations', async () => {
    const server = createServer()
    const simpleRequestBodies = [
      'text/plain',
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=----x',
    ]
    for (const contentType of simpleRequestBodies) {
      for (const pathname of ['/dashboard/api/m365/probe', '/dashboard/api/refresh']) {
        const response = await server.handle(new Request(`http://localhost${pathname}`, {
          method: 'POST',
          headers: { 'content-type': contentType },
        }))
        expect(response.status).toBe(403)
      }
    }

    const removal = await server.handle(new Request('http://localhost/dashboard/api/accounts/work', {
      method: 'DELETE',
      headers: { 'content-type': 'text/plain' },
    }))
    expect(removal.status).toBe(403)
  })

  test('does not answer OPTIONS /dashboard with a permissive preflight', async () => {
    const response = await createServer().handle(new Request('http://localhost/dashboard', {
      method: 'OPTIONS',
      headers: { 'origin': 'https://evil.example', 'access-control-request-method': 'POST' },
    }))

    expect(response.status).not.toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })
})
