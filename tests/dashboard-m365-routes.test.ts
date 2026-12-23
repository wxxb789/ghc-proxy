import type { AccountManagementSnapshot } from '~/accounts/manager'
import type { DashboardAccountManagement } from '~/slices/dashboard/route'

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { AccountManagementError } from '~/accounts/manager'
import { createTargetRuntime } from '~/accounts/target-runtime'
import { MscAuthError, setMsalBrokerLoader } from '~/clients/msc-auth'
import { setProviderConfigForTests } from '~/lib/provider-config'
import { createDashboardRoutes } from '~/slices/dashboard/route'
import { createAccountRuntime, resetAccountRuntimes } from '~/state'

import {
  restoreStateSnapshot,
  saveStateSnapshot,
  setupDefaultTestState,
} from './helpers'
import { BROKER_ACCOUNT, createTestBroker, LOKI } from './helpers/m365'

let snapshot: ReturnType<typeof saveStateSnapshot>

beforeEach(() => {
  snapshot = saveStateSnapshot()
  setupDefaultTestState()
  setProviderConfigForTests({ m365: { endpoints: [LOKI] } })
})

afterEach(() => {
  setMsalBrokerLoader()
  setProviderConfigForTests()
  resetAccountRuntimes()
  restoreStateSnapshot(snapshot)
})

type M365TargetInput = Parameters<DashboardAccountManagement['registerM365Target']>[0]
type M365ConfigureInput = Parameters<DashboardAccountManagement['configureM365Target']>[0]

/**
 * A route-level fake: the account table starts GitHub-only and registration
 * adds the reserved M365 target, so responses show whether the route reports
 * the post-mutation state.
 */
function fakeManager() {
  const github = createAccountRuntime('default')
  const m365 = createTargetRuntime('m365', 'm365', { mscAuthAccount: 'home-account' })
  let accounts: AccountManagementSnapshot['accounts'] = [
    { name: 'default', hostname: 'default.localhost', isDefault: true, runtime: github },
    { name: 'work', hostname: 'work.localhost', isDefault: false, runtime: createAccountRuntime('work') },
  ]
  return {
    getAccountSnapshot: (): AccountManagementSnapshot => ({
      routing: { baseHostname: 'localhost', defaultAccount: 'default', routingEnabled: true },
      accounts,
    }),
    registerM365Target: mock(async (_input: M365TargetInput) => {
      accounts = [...accounts, { name: 'm365', hostname: 'm365.localhost', isDefault: false, runtime: m365 }]
    }),
    configureM365Target: mock(async (_input: M365ConfigureInput) => {}),
    removeAccount: mock(async (_accountName: string) => {}),
    beginAddAccount: mock(async () => {
      throw new Error('not used')
    }),
    bootstrapAccountRouting: mock(async () => {}),
    getAuthenticationSession: () => undefined,
    setDefaultAccount: mock(async () => {}),
  } satisfies DashboardAccountManagement
}

function dashboardRequest(
  path: string,
  init: { method?: string, body?: unknown, origin?: string } = {},
): Request {
  const headers: Record<string, string> = {}
  if (init.body !== undefined)
    headers['content-type'] = 'application/json'
  if (init.origin)
    headers.origin = init.origin
  return new Request(`http://localhost${path}`, {
    method: init.method ?? 'POST',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
}

describe('M365 Dashboard provider readiness', () => {
  test('probes Microsoft tenant via WAM and reports provider-config.json when no Microsoft tenant account is present', async () => {
    setProviderConfigForTests({})
    setMsalBrokerLoader(async () => createTestBroker({
      getAllAccounts: async () => [{ ...BROKER_ACCOUNT, username: 'user@contoso.com', tenantId: '11111111-1111-1111-1111-111111111111' }],
    }))
    const app = createDashboardRoutes()
    const probe = await app.handle(dashboardRequest('/dashboard/api/m365/probe'))
    expect(probe.status).toBe(200)
    expect(await probe.json()).toMatchObject({ brokerAvailable: true, failedStep: 'configuration', error: expect.stringContaining('provider-config.json') })
    const state = await app.handle(dashboardRequest('/dashboard/api/m365', { method: 'GET' }))
    expect(await state.json()).toMatchObject({ endpoints: [], availability: { status: 'unavailable' }, onboarding: { status: 'unavailable' } })
  })

  test('activates built-in Microsoft provider defaults when WAM probe finds a @microsoft.com account', async () => {
    setProviderConfigForTests({})
    setMsalBrokerLoader(async () => createTestBroker({
      getAllAccounts: async () => [{ ...BROKER_ACCOUNT, username: 'alice@microsoft.com', tenantId: '72f988bf-86f1-41af-91ab-2d7cd011db47' }],
    }))
    const app = createDashboardRoutes({ accountManager: fakeManager() })
    const probe = await app.handle(dashboardRequest('/dashboard/api/m365/probe'))
    expect(probe.status).toBe(200)
    expect(await probe.json()).toMatchObject({ platformSupported: true, brokerAvailable: true, accountCount: 1 })
    const state = await app.handle(dashboardRequest('/dashboard/api/m365', { method: 'GET' }))
    const body = await state.json() as { endpoints: string[], onboarding: { status: string } }
    expect(body.endpoints.length).toBeGreaterThanOrEqual(2)
    expect(body.onboarding.status).toBe('available')
  })

  test('lists broker accounts for the configured application', async () => {
    const loader = mock(async () => createTestBroker())
    setMsalBrokerLoader(loader)
    const response = await createDashboardRoutes().handle(dashboardRequest('/dashboard/api/m365/probe'))
    expect(await response.json()).toMatchObject({
      platformSupported: true,
      brokerAvailable: true,
      accountCount: 1,
      accounts: [{ upn: BROKER_ACCOUNT.username, homeAccountId: BROKER_ACCOUNT.homeAccountId, tenantId: LOKI.tenantId }],
    })
    expect(loader).toHaveBeenCalledWith(expect.objectContaining({ clientId: LOKI.clientId, tenantId: LOKI.tenantId }))
  })

  test('reports the broker as unavailable if the plugin cannot load', async () => {
    setMsalBrokerLoader(async () => {
      throw new MscAuthError('Install the optional WAM packages.', 'broker')
    })
    const response = await createDashboardRoutes().handle(dashboardRequest('/dashboard/api/m365/probe'))
    expect(await response.json()).toMatchObject({ brokerAvailable: false, failedStep: 'broker' })
  })
})

describe('POST /dashboard/api/m365/register', () => {
  test('passes the parsed target to the manager and returns the registered projection', async () => {
    const manager = fakeManager()
    const app = createDashboardRoutes({ accountManager: manager, serverPort: 4141 })

    const response = await app.handle(dashboardRequest('/dashboard/api/m365/register', {
      origin: 'http://localhost',
      body: {
        account: 'home-account',
        hostname: 'm365.localhost',
        endpoint: ' https://alternate.example.test/api/v1/llmapi/ ',
      },
    }))

    expect(response.status).toBe(200)
    expect(manager.registerM365Target).toHaveBeenCalledWith({
      account: 'home-account',
      hostname: 'm365.localhost',
      endpoint: 'https://alternate.example.test/api/v1/llmapi',
    })
    expect(await response.json()).toMatchObject({
      schemaVersion: 1,
      registered: true,
      hostname: 'm365.localhost',
      account: 'home-account',
      onboarding: { status: 'available' },
    })
  })

  test('accepts an empty body and forwards a null account', async () => {
    const manager = fakeManager()
    const app = createDashboardRoutes({ accountManager: manager })

    const empty = await app.handle(dashboardRequest('/dashboard/api/m365/register', { body: {} }))
    const unpinned = await app.handle(dashboardRequest('/dashboard/api/m365/register', { body: { account: null } }))

    expect(empty.status).toBe(200)
    expect(unpinned.status).toBe(200)
    expect(manager.registerM365Target.mock.calls).toEqual([[{}], [{ account: null }]])
  })

  const invalidBodies: Array<{ name: string, body: unknown }> = [
    { name: 'an unknown field', body: { account: 'home', extra: true } },
    { name: 'an empty hostname', body: { hostname: '' } },
    { name: 'a non-HTTPS endpoint', body: { endpoint: 'http://gateway.example.test/api/v1/llmapi' } },
    { name: 'an endpoint with a query', body: { endpoint: 'https://gateway.example.test/api/v1/llmapi?x=1' } },
    { name: 'a non-string account', body: { account: 42 } },
  ]
  for (const { name, body } of invalidBodies) {
    test(`rejects ${name} with 400 before reaching the manager`, async () => {
      const manager = fakeManager()
      const response = await createDashboardRoutes({ accountManager: manager })
        .handle(dashboardRequest('/dashboard/api/m365/register', { body }))

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: { message: 'Invalid M365 target payload.', type: 'invalid_request_error' },
      })
      expect(manager.registerM365Target).not.toHaveBeenCalled()
    })
  }
})

describe('POST /dashboard/api/m365/account', () => {
  test('forwards only the parsed account selection', async () => {
    const manager = fakeManager()
    const app = createDashboardRoutes({ accountManager: manager })

    const selected = await app.handle(dashboardRequest('/dashboard/api/m365/account', {
      body: { account: 'work-account', hostname: 'ignored.localhost' },
    }))
    const cleared = await app.handle(dashboardRequest('/dashboard/api/m365/account', {
      body: { account: null },
    }))

    expect(selected.status).toBe(200)
    expect(cleared.status).toBe(200)
    expect(manager.configureM365Target.mock.calls).toEqual([
      [{ account: 'work-account' }],
      [{ account: null }],
    ])
    expect(await selected.json()).toMatchObject({ schemaVersion: 1, registered: false })
  })

  test('rejects an invalid selection with 400 before reaching the manager', async () => {
    const manager = fakeManager()
    const response = await createDashboardRoutes({ accountManager: manager })
      .handle(dashboardRequest('/dashboard/api/m365/account', { body: { account: 42 } }))

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { message: 'Invalid account selection payload.' },
    })
    expect(manager.configureM365Target).not.toHaveBeenCalled()
  })
})

describe('POST /dashboard/api/m365/hostname', () => {
  test('forwards only the parsed hostname', async () => {
    const manager = fakeManager()
    const response = await createDashboardRoutes({ accountManager: manager })
      .handle(dashboardRequest('/dashboard/api/m365/hostname', {
        body: { hostname: 'copilot.localhost', account: 'ignored' },
      }))

    expect(response.status).toBe(200)
    expect(manager.configureM365Target).toHaveBeenCalledWith({ hostname: 'copilot.localhost' })
    expect(await response.json()).toMatchObject({ schemaVersion: 1, registered: false })
  })

  const invalidBodies: Array<{ name: string, body: unknown }> = [
    { name: 'a missing hostname', body: {} },
    { name: 'an empty hostname', body: { hostname: '' } },
    { name: 'an unknown field', body: { hostname: 'copilot.localhost', extra: true } },
  ]
  for (const { name, body } of invalidBodies) {
    test(`rejects ${name} with 400 before reaching the manager`, async () => {
      const manager = fakeManager()
      const response = await createDashboardRoutes({ accountManager: manager })
        .handle(dashboardRequest('/dashboard/api/m365/hostname', { body }))

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: { message: 'Invalid hostname payload.' },
      })
      expect(manager.configureM365Target).not.toHaveBeenCalled()
    })
  }
})

describe('DELETE /dashboard/api/accounts/:accountName', () => {
  test('removes the decoded account name and returns the routing summary', async () => {
    const manager = fakeManager()
    const app = createDashboardRoutes({ accountManager: manager })

    const response = await app.handle(dashboardRequest(
      `/dashboard/api/accounts/${encodeURIComponent('work')}`,
      { method: 'DELETE', origin: 'http://localhost' },
    ))
    const spaced = await app.handle(dashboardRequest(
      `/dashboard/api/accounts/${encodeURIComponent('old work')}`,
      { method: 'DELETE' },
    ))

    expect(response.status).toBe(200)
    expect(spaced.status).toBe(200)
    expect(manager.removeAccount.mock.calls).toEqual([['work'], ['old work']])
    expect(await response.json()).toMatchObject({
      schemaVersion: 1,
      baseHostname: 'localhost',
      defaultAccount: 'default',
      routingEnabled: true,
    })
  })
})

describe('Dashboard M365 and account-removal mutation guards', () => {
  const mutations: Array<{
    name: string
    path: string
    method: string
    body?: unknown
    managerMethod: (manager: ReturnType<typeof fakeManager>) => ReturnType<typeof mock>
  }> = [
    { name: 'register', path: '/dashboard/api/m365/register', method: 'POST', body: { hostname: 'm365.localhost' }, managerMethod: m => m.registerM365Target },
    { name: 'account', path: '/dashboard/api/m365/account', method: 'POST', body: { account: 'home' }, managerMethod: m => m.configureM365Target },
    { name: 'hostname', path: '/dashboard/api/m365/hostname', method: 'POST', body: { hostname: 'm365.localhost' }, managerMethod: m => m.configureM365Target },
    { name: 'remove account', path: '/dashboard/api/accounts/work', method: 'DELETE', managerMethod: m => m.removeAccount },
  ]

  for (const mutation of mutations) {
    test(`${mutation.name}: reports 409 without account management`, async () => {
      const response = await createDashboardRoutes()
        .handle(dashboardRequest(mutation.path, { method: mutation.method, body: mutation.body }))

      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({
        error: {
          message: 'Account management is unavailable for this process configuration.',
          type: 'invalid_request_error',
        },
      })
    })

    test(`${mutation.name}: rejects a cross-origin request before reaching the manager`, async () => {
      const manager = fakeManager()
      const response = await createDashboardRoutes({ accountManager: manager })
        .handle(dashboardRequest(mutation.path, {
          method: mutation.method,
          body: mutation.body,
          origin: 'https://attacker.example',
        }))

      expect(response.status).toBe(403)
      expect(mutation.managerMethod(manager)).not.toHaveBeenCalled()
    })

    test(`${mutation.name}: maps manager failures to their status or a generic 500`, async () => {
      const manager = fakeManager()
      const app = createDashboardRoutes({ accountManager: manager })
      const managerMethod = mutation.managerMethod(manager)

      managerMethod.mockImplementationOnce(async () => {
        throw new AccountManagementError('Account "work" was not found.', 404)
      })
      const known = await app.handle(dashboardRequest(mutation.path, { method: mutation.method, body: mutation.body }))
      managerMethod.mockImplementationOnce(async () => {
        throw new Error('private failure detail')
      })
      const unknown = await app.handle(dashboardRequest(mutation.path, { method: mutation.method, body: mutation.body }))

      expect(known.status).toBe(404)
      expect(await known.json()).toMatchObject({ error: { message: 'Account "work" was not found.' } })
      expect(unknown.status).toBe(500)
      const unknownBody = await unknown.text()
      expect(JSON.parse(unknownBody)).toMatchObject({ error: { message: 'Account management request failed.' } })
      expect(unknownBody).not.toContain('private failure detail')
    })
  }
})
