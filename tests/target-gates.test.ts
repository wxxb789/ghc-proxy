import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { createTargetRuntime } from '~/accounts/target-runtime'
import { setMsalBrokerLoader } from '~/clients/msc-auth'
import { compileAccountRouting } from '~/lib/account-routing'
import { setProviderConfigForTests } from '~/lib/provider-config'
import { enforceTargetGates } from '~/lib/target-gates'
import { createServer } from '~/server'
import { runtimeStore } from '~/state'
import {
  configureAccountRuntimes,
  createAccountRuntime,
  resetAccountRuntimes,
  runWithAccountRuntime,
  setTargetAvailability,
} from '~/state/account-runtime'

import { createTestBroker, LOKI, SBT } from './helpers/m365'

const loopbackServer = {
  requestIP: () => ({ address: '127.0.0.1' }),
}
const remoteServer = {
  requestIP: () => ({ address: '192.168.1.20' }),
}

let previousFetch: typeof fetch

function requestTo(hostname: string, pathname: string): Request {
  return new Request(`http://${hostname}${pathname}`, { method: 'POST' })
}

function activate(targets: 'm365-only' | 'mixed') {
  const m365 = createTargetRuntime('m365', 'm365')
  if (targets === 'm365-only') {
    configureAccountRuntimes(
      compileAccountRouting({
        baseHostname: 'localhost',
        defaultAccount: 'm365',
        hostnames: { 'm365.localhost': 'm365' },
      }, []),
      [m365],
    )
    return m365
  }

  const github = createAccountRuntime('default')
  configureAccountRuntimes(
    compileAccountRouting({
      baseHostname: 'localhost',
      defaultAccount: 'default',
      hostnames: {
        'default.localhost': 'default',
        'm365.localhost': 'm365',
      },
    }, ['default']),
    [github, m365],
  )
  return m365
}

describe('per-target gates', () => {
  beforeEach(() => {
    setProviderConfigForTests({ m365: { endpoints: [LOKI] } })
    previousFetch = globalThis.fetch
    const stub = async () =>
      Response.json({
        data: [{
          id: 'claude-opus-5.5',
          name: 'Claude Opus 5.5',
          supported_endpoints: ['/v1/messages'],
          capabilities: { type: 'chat' },
        }],
      })
    globalThis.fetch = stub as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = previousFetch
    setMsalBrokerLoader()
    setProviderConfigForTests()
  })

  test('leaves a GitHub target untouched', async () => {
    const m365 = activate('mixed')
    void m365
    const github = createAccountRuntime('default')
    const refusal = await runWithAccountRuntime(github, () =>
      enforceTargetGates(requestTo('default.localhost', '/chat/completions'), remoteServer))
    expect(refusal).toBeUndefined()
  })

  test('rejects a non-loopback peer on the M365 target', async () => {
    const m365 = activate('m365-only')
    const refusal = await runWithAccountRuntime(m365, () =>
      enforceTargetGates(requestTo('m365.localhost', '/v1/messages'), remoteServer))

    expect(refusal?.status).toBe(403)
    await expect(refusal!.json()).resolves.toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error' },
    })
  })

  test('rejects a live Node peer even without a resolved address', async () => {
    const m365 = activate('m365-only')
    const nodeRequest = Object.assign(requestTo('m365.localhost', '/v1/messages'), {
      runtime: { name: 'node' },
      ip: undefined,
    })
    const refusal = await runWithAccountRuntime(m365, () =>
      enforceTargetGates(nodeRequest, null))

    expect(refusal?.status).toBe(403)
  })

  test('serves an in-process request without a live peer', async () => {
    const m365 = activate('m365-only')
    const refusal = await runWithAccountRuntime(m365, () =>
      enforceTargetGates(requestTo('m365.localhost', '/v1/models'), undefined))

    expect(refusal).toBeUndefined()
  })

  test('refuses foreign inference endpoints, naming the Messages endpoint', async () => {
    const m365 = activate('m365-only')
    const refusal = await runWithAccountRuntime(m365, () =>
      enforceTargetGates(requestTo('m365.localhost', '/v1/chat/completions'), loopbackServer))

    expect(refusal?.status).toBe(400)
    await expect(refusal!.json()).resolves.toMatchObject({
      error: { message: expect.stringContaining('/v1/messages') },
    })
  })

  test('admits Messages, Responses creation, and Chat Completions for SBT and refuses other inference paths', async () => {
    setProviderConfigForTests({ m365: { endpoints: [SBT] } })
    const m365 = activate('m365-only')

    await runWithAccountRuntime(m365, async () => {
      for (const pathname of ['/v1/messages', '/responses', '/v1/responses', '/chat/completions', '/v1/chat/completions'])
        await expect(enforceTargetGates(requestTo('m365.localhost', pathname), loopbackServer)).resolves.toBeUndefined()
      for (const pathname of ['/v1/embeddings', '/responses/resp_1']) {
        const refusal = await enforceTargetGates(requestTo('m365.localhost', pathname), loopbackServer)
        expect(refusal?.status).toBe(400)
        await expect(refusal!.json()).resolves.toEqual({
          error: { message: expect.stringContaining('/v1/chat/completions'), type: 'invalid_request_error' },
        })
      }
    })
  })

  test('passes dashboard paths to their own guard', async () => {
    const m365 = activate('m365-only')
    setTargetAvailability(m365, { status: 'unavailable', cause: 'no matching broker account' })

    const refusal = await runWithAccountRuntime(m365, () =>
      enforceTargetGates(requestTo('m365.localhost', '/dashboard'), loopbackServer))

    expect(refusal).toBeUndefined()
  })

  test('answers an unavailable target with its cause', async () => {
    const m365 = activate('m365-only')
    setTargetAvailability(m365, { status: 'unavailable', cause: 'no matching broker account' })
    setMsalBrokerLoader(async () => createTestBroker({ getAllAccounts: async () => [] }))

    const refusal = await runWithAccountRuntime(m365, () =>
      enforceTargetGates(requestTo('m365.localhost', '/v1/messages'), loopbackServer))

    expect(refusal?.status).toBe(503)
    await expect(refusal!.json()).resolves.toMatchObject({
      type: 'error',
      error: { message: expect.stringMatching(/unavailable: .+/) },
    })
  })

  test('answers Responses creation on an unavailable target in the OpenAI envelope', async () => {
    const m365 = activate('m365-only')
    setTargetAvailability(m365, { status: 'unavailable', cause: 'no matching broker account' })
    setMsalBrokerLoader(async () => createTestBroker({ getAllAccounts: async () => [] }))

    const refusal = await runWithAccountRuntime(m365, () =>
      enforceTargetGates(requestTo('m365.localhost', '/v1/responses'), loopbackServer))

    expect(refusal?.status).toBe(503)
    await expect(refusal!.json()).resolves.toEqual({
      error: { message: expect.stringMatching(/unavailable: .+/), type: 'invalid_request_error' },
    })
  })

  test('recovers once the broker answers again', async () => {
    const m365 = activate('m365-only')
    setTargetAvailability(m365, { status: 'unavailable', cause: 'expired' })
    setMsalBrokerLoader(async () => createTestBroker())

    const refusal = await runWithAccountRuntime(m365, () =>
      enforceTargetGates(requestTo('m365.localhost', '/v1/messages'), loopbackServer))

    expect(refusal).toBeUndefined()
    expect(m365.models.getModelIds()).toEqual(['claude-opus-5.5'])
  })
  test('refuses the proxy token route end to end without reaching its handler', async () => {
    const m365 = activate('m365-only')
    m365.auth.copilotToken = 'personal-microsoft-token'

    const response = await runWithAccountRuntime(m365, () =>
      createServer().handle(new Request('http://m365.localhost/token')))
    const body = await response.text()

    expect(response.status).toBe(400)
    expect(body).not.toContain('personal-microsoft-token')
    expect(JSON.parse(body)).toEqual({
      error: { message: expect.stringContaining('/v1/messages'), type: 'invalid_request_error' },
    })
  })

  test('records a refused request in the request history', async () => {
    runtimeStore.requests.reset()
    const m365 = activate('m365-only')
    setTargetAvailability(m365, { status: 'unavailable', cause: 'no matching broker account' })
    setMsalBrokerLoader(async () => createTestBroker({ getAllAccounts: async () => [] }))

    const server = createServer()
    const response = await runWithAccountRuntime(m365, () => server.handle(
      new Request('http://m365.localhost/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-opus-5.5', messages: [] }),
      }),
    ))
    await response.text()

    expect(response.status).toBe(503)
    const snapshot = runtimeStore.requests.snapshot()
    expect(snapshot.totals.failed).toBe(1)
    expect(snapshot.active.some(entry => entry.endpoint === '/v1/messages')).toBe(false)
    expect(snapshot.recent.find(entry => entry.endpoint === '/v1/messages')).toMatchObject({
      state: 'failed',
      status: 503,
      errorSummary: 'HTTP 503 (invalid_request_error)',
    })
  })
})

// The M365 allow-list, stated independently of the gate. Every route the real
// server registers is checked against it, so a route added later is refused
// on the M365 target unless it is added here deliberately.
const M365_SERVED_PATHS = new Set([
  '/',
  '/health',
  '/models',
  '/v1/models',
  '/v1/messages',
  '/v1/messages/count_tokens',
  '/responses',
  '/v1/responses',
])
const ANTHROPIC_PATHS = new Set(['/v1/messages', '/v1/messages/count_tokens'])

function servedOnM365(pathname: string): boolean {
  return M365_SERVED_PATHS.has(pathname) || pathname === '/dashboard' || pathname.startsWith('/dashboard/')
}

function errorEnvelope(pathname: string, message: unknown) {
  const body = { error: { message, type: 'invalid_request_error' } }
  return ANTHROPIC_PATHS.has(pathname) ? { type: 'error', ...body } : body
}

interface RouteCase { method: string, path: string }

// `OPTIONS /*` is the CORS catch-all, not a path a client names.
const registeredRoutes: Array<RouteCase> = createServer().routes.filter(route => !route.path.includes('*')).map(route => ({ method: route.method, path: route.path.replaceAll(/:\w+/g, 'x') }))

describe('M365 Loki allow-list over every registered route', () => {
  beforeEach(() => setProviderConfigForTests({ m365: { endpoints: [LOKI] } }))
  afterEach(() => setProviderConfigForTests())

  test('enumerates the proxy-specific routes it must refuse', () => {
    const paths = registeredRoutes.map(route => route.path)
    expect(paths).toEqual(expect.arrayContaining([
      '/token',
      '/usage',
      '/decisions',
      '/v1/decisions',
      '/systemone',
      '/v1/systemone',
    ]))
  })

  for (const { method, path } of registeredRoutes) {
    test(`${method} ${path} from loopback is ${servedOnM365(path) ? 'admitted' : 'refused'}`, async () => {
      const m365 = activate('m365-only')
      const refusal = await runWithAccountRuntime(m365, () => enforceTargetGates(
        new Request(`http://m365.localhost${path}`, { method }),
        loopbackServer,
      ))

      if (servedOnM365(path)) {
        expect(refusal).toBeUndefined()
        return
      }
      expect(refusal?.status).toBe(400)
      await expect(refusal!.json()).resolves.toEqual(
        errorEnvelope(path, expect.stringContaining('/v1/messages')),
      )
    })

    test(`${method} ${path} from a remote peer is refused in its dialect`, async () => {
      const m365 = activate('m365-only')
      const refusal = await runWithAccountRuntime(m365, () => enforceTargetGates(
        new Request(`http://m365.localhost${path}`, { method }),
        remoteServer,
      ))

      expect(refusal?.status).toBe(403)
      await expect(refusal!.json()).resolves.toEqual(
        errorEnvelope(path, expect.stringContaining('local machine')),
      )
    })
  }

  for (const { path, served } of [
    { path: '/v1/models/', served: true },
    { path: '/dashboard/', served: true },
    { path: '/token/', served: false },
    { path: '/v1/decisions/', served: false },
    { path: '/dashboardx', served: false },
    { path: '/v1/messages//', served: false },
    { path: '/v1/responses/', served: true },
    { path: '/v1/responses/resp_1', served: false },
    { path: '/v1/responses/input_tokens', served: false },
    { path: '/v2/messages', served: false },
    { path: '/unknown', served: false },
  ]) {
    test(`${path} is ${served ? 'admitted' : 'refused'} after trailing-slash normalization`, async () => {
      const m365 = activate('m365-only')
      const refusal = await runWithAccountRuntime(m365, () =>
        enforceTargetGates(requestTo('m365.localhost', path), loopbackServer))

      expect(refusal?.status).toBe(served ? undefined : 400)
    })
  }
})

afterAll(() => {
  resetAccountRuntimes()
})
