import type { AccountManagerDependencies } from '~/accounts/manager'
import type { AccountRuntime } from '~/state'

import fs from 'node:fs/promises'

import { describe, expect, mock, test } from 'bun:test'

import { AccountManager, createAccountManagerPersistence } from '~/accounts/manager'
import { compileAccountRouting } from '~/lib/account-routing'
import { readGitHubCredentials } from '~/lib/credentials'
import { createServer } from '~/server'
import {
  configureAccountRuntimes,
  getCurrentAccountName,
  resolveRequestAccountRuntime,
} from '~/state'
import {
  buildAccountManagerDeps,
  buildAccountRuntime,
  buildBootstrapAccountState,
  buildInitialAccountState,
  createPersistedAccountFixture,
  DEFAULT_DEVICE_AUTH,
  useAccountRuntimeReset,
} from './helpers/account-manager'

useAccountRuntimeReset()

const routeName = (url: string) => resolveRequestAccountRuntime(new Request(url))?.name

describe('AccountManager', () => {
  test('bootstraps the legacy account as default with an editable hostname', async () => {
    const manager = new AccountManager(buildBootstrapAccountState(), buildAccountManagerDeps())

    expect(manager.getRoutingSummary()).toEqual({ baseHostname: 'localhost', defaultAccount: 'default', routingEnabled: false })
    expect(manager.getAccountSnapshot().accounts).toEqual([expect.objectContaining({ name: 'default', hostname: 'default-account.localhost', isDefault: true })])
    await expect(manager.beginAddAccount({ accountName: 'account1', hostname: 'account1.localhost' })).rejects.toMatchObject({ status: 409 })

    await manager.bootstrapAccountRouting('personal.localhost')

    expect(manager.getRoutingSummary()).toEqual({ baseHostname: 'localhost', defaultAccount: 'default', routingEnabled: true })
    expect(routeName('http://localhost/token')).toBe('default')
    expect(routeName('http://personal.localhost/token')).toBe('default')
    expect(routeName('http://default-account.localhost/token')).toBeUndefined()
  })

  test('failed legacy bootstrap restores routing-disabled behavior', async () => {
    const manager = new AccountManager(buildBootstrapAccountState(), buildAccountManagerDeps({
      persistence: {
        addAccount: async (_i, apply) => apply(),
        removeAccount: async (_n, _r, apply) => apply(),
        persistRouting: async (_r, apply) => {
          apply()
          throw new Error('disk failure')
        },
      },
    }))

    await expect(manager.bootstrapAccountRouting('personal.localhost')).rejects.toThrow('Could not enable named-account routing.')
    expect(manager.getRoutingSummary().routingEnabled).toBe(false)
    expect(routeName('http://arbitrary.example/token')).toBe('default')
  })

  test('hot-enables exact routing through the Dashboard bootstrap endpoint', async () => {
    const manager = new AccountManager(buildBootstrapAccountState(), buildAccountManagerDeps())
    const app = createServer({ accountManager: manager })

    expect((await app.handle(new Request('http://unknown.localhost/'))).status).toBe(200)

    const bootstrap = await app.handle(new Request('http://localhost/dashboard/api/accounts/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
      body: JSON.stringify({ hostname: 'personal.localhost' }),
    }))

    expect(bootstrap.status).toBe(200)
    expect(await bootstrap.json()).toMatchObject({ routingEnabled: true })
    expect((await app.handle(new Request('http://unknown.localhost/'))).status).toBe(421)
    expect(await (await app.handle(new Request('http://personal.localhost/token'))).json()).toEqual({ token: 'copilot-default' })
  })

  test('publishes the table it owns when constructed', () => {
    const state = buildInitialAccountState()
    const manager = new AccountManager(state, buildAccountManagerDeps())

    expect(manager.getAccountSnapshot().accounts.find(a => a.name === 'account1')?.hostname).toBe('account1.localhost')
    expect(resolveRequestAccountRuntime(new Request('http://account1.localhost/token'))).toBe(state.runtimes[1])
  })

  test('lists routed account descriptors and stable dedicated hostnames', () => {
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps())
    const { accounts, routing } = manager.getAccountSnapshot()

    expect(accounts.map(a => ({ name: a.name, hostname: a.hostname, isDefault: a.isDefault, login: a.runtime.auth.githubLogin }))).toEqual([
      { name: 'account1', hostname: 'account1.localhost', isDefault: false, login: 'bob' },
      { name: 'default', hostname: 'default.localhost', isDefault: true, login: 'alice' },
    ])
    expect(routing).toEqual({ baseHostname: 'localhost', defaultAccount: 'default', routingEnabled: true })
  })

  test('adds an authenticated account only after persistence and installs its exact route', async () => {
    const addAccount = mock(async (_input, applyRuntime: () => void) => applyRuntime())
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps({
      persistence: { addAccount, removeAccount: async (_n, _r, a) => a(), persistRouting: async (_r, a) => a() },
    }))

    const session = await manager.beginAddAccount({ accountName: 'account2', hostname: 'account2.localhost' })
    const completed = await manager.waitForAuthentication(session.id)

    expect(session).toMatchObject({ id: 'session-1', state: 'pending', accountName: 'account2', hostname: 'account2.localhost', authorization: { userCode: 'ABCD-1234' } })
    expect(JSON.stringify(session)).not.toContain('github-account2')
    expect(completed).toMatchObject({ state: 'succeeded' })
    expect(addAccount).toHaveBeenCalledTimes(1)
    expect(routeName('http://account2.localhost/token')).toBe('account2')
    expect(routeName('http://unknown.localhost/token')).toBeUndefined()
  })

  test('authentication failure does not persist or install an account', async () => {
    const addAccount = mock(async (_input, applyRuntime: () => void) => applyRuntime())
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps({
      beginAuthentication: async () => ({ authorization: DEFAULT_DEVICE_AUTH, completion: Promise.reject(new Error('raw secret upstream failure')) }),
      persistence: { addAccount, removeAccount: async (_n, _r, a) => a(), persistRouting: async (_r, a) => a() },
    }))

    const session = await manager.beginAddAccount({ accountName: 'account2', hostname: 'account2.localhost' })
    const failed = await manager.waitForAuthentication(session.id)

    expect(failed).toMatchObject({ state: 'failed', message: 'Account authentication failed.' })
    expect(JSON.stringify(failed)).not.toContain('raw secret')
    expect(addAccount).not.toHaveBeenCalled()
    expect(routeName('http://account2.localhost/token')).toBeUndefined()
  })

  test('persistence failure stops refresh and leaves routing unchanged', async () => {
    const stopRefresh = mock(() => {})
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps({
      beginAuthentication: async () => ({
        authorization: DEFAULT_DEVICE_AUTH,
        completion: Promise.resolve({ githubToken: 'private-token', runtime: buildAccountRuntime('account2', 'carol', 'private-token'), stopRefresh }),
      }),
      persistence: {
        addAccount: async () => { throw new Error('disk failed with private-token') },
        persistRouting: async (_r, a) => a(),
        removeAccount: async (_n, _r, a) => a(),
      },
    }))

    const session = await manager.beginAddAccount({ accountName: 'account2', hostname: 'account2.localhost' })
    expect(await manager.waitForAuthentication(session.id)).toMatchObject({ state: 'failed', message: 'Account authentication failed.' })
    expect(stopRefresh).toHaveBeenCalledTimes(1)
    expect(routeName('http://account2.localhost/token')).toBeUndefined()
  })

  test('switches the base hostname without changing dedicated hostname routes', async () => {
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps())
    await manager.setDefaultAccount('account1')

    expect(routeName('http://localhost/token')).toBe('account1')
    expect(routeName('http://default.localhost/token')).toBe('default')
    expect(routeName('http://account1.localhost/token')).toBe('account1')
  })

  test('failed default persistence preserves the previous default', async () => {
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps({
      persistence: {
        addAccount: async (_i, a) => a(),
        removeAccount: async (_n, _r, a) => a(),
        persistRouting: async () => { throw new Error('disk failure') },
      },
    }))

    await expect(manager.setDefaultAccount('account1')).rejects.toThrow('Could not switch the default account.')
    expect(routeName('http://localhost/token')).toBe('default')
  })

  test('rejects duplicate names and hostnames while another authentication is pending', async () => {
    const deferred = Promise.withResolvers<{ githubToken: string, runtime: AccountRuntime, stopRefresh: () => void }>()
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps({
      beginAuthentication: async () => ({ authorization: DEFAULT_DEVICE_AUTH, completion: deferred.promise }),
    }))

    const session = await manager.beginAddAccount({ accountName: 'account2', hostname: 'account2.localhost' })
    await expect(manager.beginAddAccount({ accountName: 'account2', hostname: 'other.localhost' })).rejects.toThrow('already exists or is being authenticated')
    await expect(manager.beginAddAccount({ accountName: 'other', hostname: 'account2.localhost' })).rejects.toThrow('already configured or reserved')
    await expect(manager.removeAccount('account2')).rejects.toMatchObject({ status: 409 })
    expect(manager.getAuthenticationSession(session.id)?.state).toBe('pending')

    deferred.resolve({ githubToken: 'github-account2', runtime: buildAccountRuntime('account2', 'carol'), stopRefresh: () => {} })
    await manager.waitForAuthentication(session.id)
  })

  test.each([
    { name: 'rejects an invalid GHE tenant before starting authentication', input: { accountName: 'account2', hostname: 'account2.localhost', gheDomain: 'github.example.com' }, expected: { message: 'Invalid GHE tenant.' }, knownAccountNames: undefined },
    { name: 'rejects the reserved M365 account name before starting authentication', input: { accountName: 'm365', hostname: 'm365.localhost' }, expected: { status: 409, message: expect.stringContaining('reserved for the Microsoft 365 gateway') }, knownAccountNames: undefined },
    { name: 'rejects the reserved M365 account name after trimming', input: { accountName: ' m365 ', hostname: 'm365.localhost' }, expected: { status: 409, message: expect.stringContaining('reserved for the Microsoft 365 gateway') }, knownAccountNames: undefined },
    { name: 'does not replace a stored account that is not currently routed', input: { accountName: 'stored-only', hostname: 'stored.localhost' }, expected: { message: expect.stringContaining('already exists or is being authenticated') }, knownAccountNames: ['default', 'account1', 'stored-only'] },
  ])('$name', async ({ input, expected, knownAccountNames }) => {
    const beginAuthentication = mock(buildAccountManagerDeps().beginAuthentication)
    const state = knownAccountNames ? { ...buildInitialAccountState(), knownAccountNames } : buildInitialAccountState()
    const manager = new AccountManager(state, buildAccountManagerDeps({ beginAuthentication }))

    await expect(manager.beginAddAccount(input)).rejects.toMatchObject(expected)
    expect(beginAuthentication).not.toHaveBeenCalled()
  })

  test('keeps a differently cased M365 name as a distinct GitHub account', async () => {
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps())
    const session = await manager.beginAddAccount({ accountName: 'M365', hostname: 'upper.localhost' })

    expect(await manager.waitForAuthentication(session.id)).toMatchObject({ state: 'succeeded' })
    expect(routeName('http://upper.localhost/token')).toBe('M365')
  })

  test('persists an added account and default switch for restart without raw tokens', async () => {
    const { paths, state, tempDir } = await createPersistedAccountFixture('ghc-proxy-account-manager-')
    try {
      const manager = new AccountManager(state, buildAccountManagerDeps({ persistence: createAccountManagerPersistence(paths) }))
      const session = await manager.beginAddAccount({ accountName: 'account2', hostname: 'account2.localhost' })
      expect(await manager.waitForAuthentication(session.id)).toMatchObject({ state: 'succeeded' })
      await manager.setDefaultAccount('account2')

      const configContent = await fs.readFile(paths.CONFIG_PATH, 'utf8')
      const credentialsContent = await fs.readFile(paths.CREDENTIALS_PATH, 'utf8')
      const config = JSON.parse(configContent) as { accountRouting: { baseHostname: string, defaultAccount: string, hostnames: Record<string, string> } }
      const credentials = await readGitHubCredentials(paths)

      expect(config.accountRouting).toEqual({
        baseHostname: 'localhost',
        defaultAccount: 'account2',
        hostnames: { 'default.localhost': 'default', 'account1.localhost': 'account1', 'account2.localhost': 'account2' },
      })
      expect(credentials?.accounts.account2).toMatchObject({ accountName: 'account2', githubToken: 'github-account2' })
      expect(credentialsContent).not.toContain('github-account2')
      expect(configContent).not.toContain('github-account2')

      const restartedRouting = compileAccountRouting(config.accountRouting, Object.keys(credentials!.accounts))
      configureAccountRuntimes(restartedRouting, [
        buildAccountRuntime('default', 'alice'),
        buildAccountRuntime('account1', 'bob'),
        buildAccountRuntime('account2', 'carol'),
      ])
      expect(routeName('http://localhost/token')).toBe('account2')
      expect(routeName('http://default.localhost/token')).toBe('default')
      expect(routeName('http://account1.localhost/token')).toBe('account1')
      expect(routeName('http://account2.localhost/token')).toBe('account2')
    }
    finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('keeps Dashboard mutations and routed HTTP identities consistent end to end', async () => {
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps())
    const app = createServer({ accountManager: manager })
    const postDashboard = (url: string, body: unknown) => app.handle(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
      body: JSON.stringify(body),
    }))

    const startResponse = await postDashboard('http://localhost/dashboard/api/accounts', { accountName: 'account2', hostname: 'account2.localhost' })
    const { authentication } = await startResponse.json() as { authentication: { id: string } }
    await manager.waitForAuthentication(authentication.id)

    const account2 = await app.handle(new Request('http://account2.localhost/token'))
    const unknown = await app.handle(new Request('http://unknown.localhost/token'))
    const switchResponse = await postDashboard('http://localhost/dashboard/api/accounts/default', { accountName: 'account2' })
    const base = await app.handle(new Request('http://localhost/token'))
    const originalDefault = await app.handle(new Request('http://default.localhost/token'))

    expect(startResponse.status).toBe(202)
    expect(await account2.json()).toEqual({ token: 'copilot-account2' })
    expect(unknown.status).toBe(421)
    expect(switchResponse.status).toBe(200)
    expect(await base.json()).toEqual({ token: 'copilot-account2' })
    expect(await originalDefault.json()).toEqual({ token: 'copilot-default' })
  })

  test('does not change the account of an in-flight base-host request during a default switch', async () => {
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps())
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const app = createServer({ accountManager: manager }).get('/__delayed-account', async () => {
      entered.resolve()
      await release.promise
      return getCurrentAccountName()
    })

    const inFlight = Promise.resolve(app.handle(new Request('http://localhost/__delayed-account')))
    await entered.promise
    await manager.setDefaultAccount('account1')
    release.resolve()

    expect(await (await inFlight).text()).toBe('default')
    expect(await (await app.handle(new Request('http://localhost/token'))).json()).toEqual({ token: 'copilot-account1' })
  })

  test('bounds retained authentication sessions by evicting settled entries', async () => {
    let nextSessionId = 0
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps({
      beginAuthentication: async ({ accountName }) => ({
        authorization: DEFAULT_DEVICE_AUTH,
        completion: Promise.resolve({ githubToken: `github-${accountName}`, runtime: buildAccountRuntime(accountName, `${accountName}-user`), stopRefresh: () => {} }),
      }),
      createSessionId: () => `session-${++nextSessionId}`,
    }))

    for (let i = 0; i < 33; i++) {
      const session = await manager.beginAddAccount({ accountName: `added-${i}`, hostname: `added-${i}.localhost` })
      await manager.waitForAuthentication(session.id)
    }

    expect(manager.getAuthenticationSession('session-1')).toBeUndefined()
    expect(manager.getAuthenticationSession('session-33')).toMatchObject({ state: 'succeeded' })
  })

  test('rejects authentication starts beyond the concurrent session limit', async () => {
    let beginCalls = 0
    let nextSessionId = 0
    const startsBlocked = Promise.withResolvers<void>()
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps({
      beginAuthentication: async () => {
        beginCalls++
        if (beginCalls <= 32)
          await startsBlocked.promise
        return { authorization: DEFAULT_DEVICE_AUTH, completion: Promise.reject(new Error('cancelled')) }
      },
      createSessionId: () => `session-${++nextSessionId}`,
    }))
    const pending = Array.from({ length: 32 }, (_, i) => manager.beginAddAccount({ accountName: `pending-${i}`, hostname: `pending-${i}.localhost` }))
    await Promise.resolve()

    try {
      await expect(manager.beginAddAccount({ accountName: 'overflow', hostname: 'overflow.localhost' })).rejects.toMatchObject({ status: 429 })
      expect(beginCalls).toBe(32)
    }
    finally {
      startsBlocked.resolve()
      await Promise.allSettled(pending)
      await manager.stop()
    }
  })

  test('aborts and waits for authentication that is still starting during shutdown', async () => {
    const deviceCodeGate = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    const beginAuthentication = mock(async (options: Parameters<AccountManagerDependencies['beginAuthentication']>[0]) => {
      signal = options.signal
      await deviceCodeGate.promise
      options.signal?.throwIfAborted()
      throw new Error('unreachable')
    })
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps({ beginAuthentication }))

    const adding = manager.beginAddAccount({ accountName: 'account2', hostname: 'account2.localhost' })
    await Promise.resolve()
    const stopping = manager.stop()

    expect(signal?.aborted).toBe(true)
    deviceCodeGate.resolve()
    await expect(adding).rejects.toThrow('shutting down')
    await stopping
  })

  test('aborts pending authentication and runs existing refresh cleanup on shutdown', async () => {
    const cleanupDefault = mock(() => {})
    const cleanupAccount1 = mock(() => {})
    const manager = new AccountManager({
      ...buildInitialAccountState(),
      refreshCleanups: new Map([['default', cleanupDefault], ['account1', cleanupAccount1]]),
    }, buildAccountManagerDeps({
      beginAuthentication: async options => ({
        authorization: DEFAULT_DEVICE_AUTH,
        completion: new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
        }),
      }),
    }))
    const session = await manager.beginAddAccount({ accountName: 'account2', hostname: 'account2.localhost' })

    await manager.stop()

    expect(manager.getAuthenticationSession(session.id)).toMatchObject({ state: 'failed' })
    expect(cleanupDefault).toHaveBeenCalledTimes(1)
    expect(cleanupAccount1).toHaveBeenCalledTimes(1)
  })
})
