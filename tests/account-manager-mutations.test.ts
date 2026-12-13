import type { AccountManagerPersistence } from '~/accounts/manager'
import type { ConfigFile } from '~/lib/config'

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'

import { AccountManager, createAccountManagerPersistence } from '~/accounts/manager'
import { createTargetRuntime } from '~/accounts/target-runtime'
import { resetMscTokenCache, setMscHelperRunner } from '~/clients/msc-auth'
import { compileAccountRouting } from '~/lib/account-routing'
import { getCachedConfig } from '~/lib/config'
import { readGitHubCredentials, writeGitHubCredential } from '~/lib/credentials'
import {
  configureAccountRuntimes,
  getCurrentAccountName,
  resolveRequestAccountRuntime,
  runWithAccountRuntime,
} from '~/state'
import {
  buildAccountManagerDeps,
  buildAccountProfilePaths,
  buildAccountRuntime,
  buildInitialAccountState,
  createPersistedAccountFixture,
  useAccountRuntimeReset,
  useCachedConfigIsolation,
} from './helpers/account-manager'

useAccountRuntimeReset()

const snapshotNames = (manager: AccountManager) => manager.getAccountSnapshot().accounts.map(a => a.name)

describe('account removal', () => {
  useCachedConfigIsolation()

  const removalFixture = () => createPersistedAccountFixture('ghc-proxy-account-removal-', {
    smallModel: 'unchanged-model',
    m365: { account: 'unchanged-broker' },
  })

  test('deletes routing and credentials together, preserves in-flight ownership, and cleans up only after commit', async () => {
    const { paths, state, tempDir } = await removalFixture()
    const cleanupDefault = mock(() => {})
    const cleanupAccount1 = mock(() => {})
    const manager = new AccountManager(
      { ...state, refreshCleanups: new Map([['default', cleanupDefault], ['account1', cleanupAccount1]]) },
      buildAccountManagerDeps({ persistence: createAccountManagerPersistence(paths) }),
    )
    const waiting = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const removedRuntime = state.runtimes[1]!
    const inFlight = runWithAccountRuntime(removedRuntime, async () => {
      entered.resolve()
      await waiting.promise
      return getCurrentAccountName()
    })

    try {
      await entered.promise
      await manager.removeAccount(' account1 ')

      expect(snapshotNames(manager)).toEqual(['default'])
      expect(resolveRequestAccountRuntime(new Request('http://account1.localhost/token'))).toBeUndefined()
      expect(resolveRequestAccountRuntime(new Request('http://default.localhost/token'))).toBe(state.runtimes[0])
      expect(removedRuntime.auth.githubToken).toBe('github-account1')
      const credentials = await readGitHubCredentials(paths)
      expect(credentials?.activeAccount).toBe('default')
      expect(Object.keys(credentials!.accounts)).toEqual(['default'])
      expect(JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8'))).toEqual({
        smallModel: 'unchanged-model',
        m365: { account: 'unchanged-broker' },
        accountRouting: { baseHostname: 'localhost', defaultAccount: 'default', hostnames: { 'default.localhost': 'default' } },
      })
      await expect(fs.stat(paths.ACCOUNT_MANAGEMENT_JOURNAL_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(cleanupAccount1).toHaveBeenCalledTimes(1)
      expect(cleanupDefault).not.toHaveBeenCalled()
      waiting.resolve()
      expect(await inFlight).toBe('account1')

      const session = await manager.beginAddAccount({ accountName: 'account1', hostname: 'account1.localhost' })
      expect(await manager.waitForAuthentication(session.id)).toMatchObject({ state: 'succeeded' })
      await manager.stop()
      expect(cleanupAccount1).toHaveBeenCalledTimes(1)
      expect(cleanupDefault).toHaveBeenCalledTimes(1)
    }
    finally {
      waiting.resolve()
      await inFlight
      await manager.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('protects the default and only target and rejects missing or stopped accounts', async () => {
    const manager = new AccountManager(buildInitialAccountState(), buildAccountManagerDeps())
    await expect(manager.removeAccount('missing')).rejects.toMatchObject({ status: 404 })
    await expect(manager.removeAccount('default')).rejects.toMatchObject({ status: 409 })
    await expect(manager.removeAccount('invalid/name')).rejects.toMatchObject({ status: 400 })
    await manager.removeAccount('account1')
    await expect(manager.removeAccount('default')).rejects.toMatchObject({ status: 409 })
    await manager.stop()
    await expect(manager.removeAccount('default')).rejects.toMatchObject({ status: 503 })
    await expect(manager.removeAccount('m365')).rejects.toMatchObject({ status: 503 })
  })

  test.each(['runtime apply', 'journal commit'] as const)('rolls back files and live routing when %s fails after runtime apply', async (failure) => {
    const { paths, state, tempDir } = await removalFixture()
    const originalConfig = await fs.readFile(paths.CONFIG_PATH, 'utf8')
    const originalCredentials = await fs.readFile(paths.CREDENTIALS_PATH, 'utf8')
    const originalCachedConfig = structuredClone(getCachedConfig())
    const cleanup = mock(() => {})
    const persistence = createAccountManagerPersistence(paths)
    const originalRemove = persistence.removeAccount
    let applied = false
    persistence.removeAccount = (accountName, routing, applyRuntime) => originalRemove(accountName, routing, () => {
      applyRuntime()
      applied = true
      expect(resolveRequestAccountRuntime(new Request('http://account1.localhost/token'))).toBeUndefined()
      expect(cleanup).not.toHaveBeenCalled()
      if (failure === 'runtime apply')
        throw new Error('failure after runtime apply')
    })
    const manager = new AccountManager({ ...state, refreshCleanups: new Map([['account1', cleanup]]) }, buildAccountManagerDeps({ persistence }))
    const removeFile = fs.rm.bind(fs)
    let commitFailed = false
    const removeSpy = failure === 'journal commit'
      ? spyOn(fs, 'rm').mockImplementation(async (filePath, options) => {
          if (filePath === paths.ACCOUNT_MANAGEMENT_JOURNAL_PATH && !commitFailed) {
            expect(applied).toBe(true)
            expect(await fs.readFile(paths.CONFIG_PATH, 'utf8')).not.toBe(originalConfig)
            expect(await fs.readFile(paths.CREDENTIALS_PATH, 'utf8')).not.toBe(originalCredentials)
            commitFailed = true
            throw new Error('journal commit failed')
          }
          return removeFile(filePath, options)
        })
      : undefined
    try {
      await expect(manager.removeAccount('account1')).rejects.toMatchObject({ status: 500 })
      expect(applied).toBe(true)
      expect(commitFailed).toBe(failure === 'journal commit')
      expect(await fs.readFile(paths.CONFIG_PATH, 'utf8')).toBe(originalConfig)
      expect(await fs.readFile(paths.CREDENTIALS_PATH, 'utf8')).toBe(originalCredentials)
      expect(getCachedConfig()).toEqual(originalCachedConfig)
      expect(resolveRequestAccountRuntime(new Request('http://account1.localhost/token'))).toBe(state.runtimes[1])
      expect(resolveRequestAccountRuntime(new Request('http://localhost/token'))).toBe(state.runtimes[0])
      expect(snapshotNames(manager)).toEqual(['account1', 'default'])
      expect(cleanup).not.toHaveBeenCalled()
      await expect(manager.beginAddAccount({ accountName: 'account1', hostname: 'other.localhost' })).rejects.toMatchObject({ status: 409 })
      await expect(fs.stat(paths.ACCOUNT_MANAGEMENT_JOURNAL_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    finally {
      removeSpy?.mockRestore()
      await manager.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  test('removes every persisted hostname alias for the deleted account', async () => {
    const { paths, state, tempDir } = await removalFixture()
    try {
      const baseHostnames = Object.fromEntries(state.routing.hostnames)
      await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({
        accountRouting: { baseHostname: state.routing.baseHostname, defaultAccount: state.routing.defaultAccount, hostnames: { ...baseHostnames, 'alias.localhost': 'account1' } },
      }))
      await createAccountManagerPersistence(paths).removeAccount('account1', {
        previous: { baseHostname: state.routing.baseHostname, defaultAccount: state.routing.defaultAccount, hostnames: baseHostnames },
        next: { baseHostname: state.routing.baseHostname, defaultAccount: state.routing.defaultAccount, hostnames: { 'default.localhost': 'default' } },
      }, () => {})
      expect((await readGitHubCredentials(paths))?.accounts.account1).toBeUndefined()
      const config = JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8')) as { accountRouting: { hostnames: Record<string, string> } }
      expect(Object.values(config.accountRouting.hostnames)).not.toContain('account1')
    }
    finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('removes the last GitHub credential when M365 is the surviving default', async () => {
    const { paths, tempDir } = await removalFixture()
    const m365 = createTargetRuntime('m365', 'm365', { mscAuthAccount: 'unchanged-broker' })
    const github = buildAccountRuntime('account1', 'bob')
    const routingConfig = { baseHostname: 'localhost', defaultAccount: 'm365', hostnames: { 'account1.localhost': 'account1', 'm365.localhost': 'm365' } }
    const manager = new AccountManager(
      { routing: compileAccountRouting(routingConfig, ['account1']), runtimes: [github, m365] },
      buildAccountManagerDeps({ persistence: createAccountManagerPersistence(paths) }),
    )
    try {
      await fs.rm(paths.CREDENTIALS_PATH)
      await writeGitHubCredential('github-account1', undefined, paths, 'account1')
      await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({ accountRouting: routingConfig, m365: { account: 'unchanged-broker' } }))

      await manager.removeAccount('account1')

      expect(await readGitHubCredentials(paths)).toBeUndefined()
      expect(snapshotNames(manager)).toEqual(['m365'])
      expect(resolveRequestAccountRuntime(new Request('http://localhost/token'))).toBe(m365)
      expect(m365.auth.mscAuthAccount).toBe('unchanged-broker')
      const persisted = JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8')) as { accountRouting: typeof routingConfig, m365: { account: string } }
      expect(persisted.m365.account).toBe('unchanged-broker')
      configureAccountRuntimes(compileAccountRouting(persisted.accountRouting, []), [m365])
      expect(resolveRequestAccountRuntime(new Request('http://m365.localhost/token'))).toBe(m365)
    }
    finally {
      await manager.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })
})

describe('M365 target mutations', () => {
  function m365Dependencies(persistM365Target?: AccountManagerPersistence['persistM365Target']) {
    return buildAccountManagerDeps({
      persistence: {
        addAccount: async (_i, a) => a(),
        removeAccount: async (_n, _r, a) => a(),
        persistRouting: async (_r, a) => a(),
        persistM365Target: persistM365Target ?? (async (_i, a) => a()),
      },
    })
  }

  beforeEach(() => {
    resetMscTokenCache()
    setMscHelperRunner(async () => ({ stdout: '', stderr: '', code: 2 }))
  })
  afterEach(() => {
    setMscHelperRunner(undefined)
    resetMscTokenCache()
  })

  test('registers the target and its hostname mapping', async () => {
    const manager = new AccountManager(buildInitialAccountState(), m365Dependencies())
    await manager.registerM365Target({ account: 'home-account' })
    expect(snapshotNames(manager)).toEqual(['account1', 'default', 'm365'])
    expect(manager.getAccountSnapshot().accounts.find(a => a.name === 'm365')?.hostname).toBe('m365.localhost')
  })

  describe('broker account precedence at registration', () => {
    let savedM365: ConfigFile['m365']
    beforeEach(() => {
      savedM365 = getCachedConfig().m365
      getCachedConfig().m365 = { account: 'saved-account' }
    })
    afterEach(() => {
      getCachedConfig().m365 = savedM365
    })

    test.each([
      { name: 'an omitted account uses --msc-auth-account', cli: 'cli-account', input: undefined, expected: 'cli-account' },
      { name: 'a blank account uses --msc-auth-account', cli: 'cli-account', input: null, expected: 'cli-account' },
      { name: 'an explicit account beats --msc-auth-account', cli: 'cli-account', input: 'dashboard-account', expected: 'dashboard-account' },
      { name: 'an omitted account uses the saved account', cli: undefined, input: undefined, expected: 'saved-account' },
      { name: 'a blank account clears the saved account', cli: undefined, input: null, expected: undefined },
    ])('$name', async ({ cli, input, expected }) => {
      const manager = new AccountManager({ ...buildInitialAccountState(), authDefaults: { mscAuthAccount: cli } }, m365Dependencies())
      await manager.registerM365Target({ account: input })
      expect(manager.getAccountSnapshot().accounts.find(a => a.name === 'm365')?.runtime.auth.mscAuthAccount).toBe(expected)
    })

    test('clearing the Dashboard account returns to --msc-auth-account', async () => {
      const manager = new AccountManager({ ...buildInitialAccountState(), authDefaults: { mscAuthAccount: 'cli-account' } }, m365Dependencies())
      await manager.registerM365Target({ account: 'dashboard-account' })
      await manager.configureM365Target({ account: null })
      expect(manager.getAccountSnapshot().accounts.find(a => a.name === 'm365')?.runtime.auth.mscAuthAccount).toBe('cli-account')
    })
  })

  test('refuses a duplicate registration', async () => {
    const manager = new AccountManager(buildInitialAccountState(), m365Dependencies())
    await manager.registerM365Target({})
    await expect(manager.registerM365Target({})).rejects.toMatchObject({ status: 409 })
  })

  test('leaves the live targets unchanged when persistence fails', async () => {
    const manager = new AccountManager(buildInitialAccountState(), m365Dependencies(async () => {
      throw new Error('disk full')
    }))
    await expect(manager.registerM365Target({})).rejects.toMatchObject({ status: 500 })
    expect(snapshotNames(manager)).toEqual(['account1', 'default'])
  })

  test('refuses a hostname that already reaches another account', async () => {
    const manager = new AccountManager(buildInitialAccountState(), m365Dependencies())
    await expect(manager.registerM365Target({ hostname: 'account1.localhost' })).rejects.toMatchObject({ status: 409 })
    expect(snapshotNames(manager)).toEqual(['account1', 'default'])
  })

  test.each([
    {
      name: 'refuses to remove the only target',
      makeManager: async () => new AccountManager({
        routing: compileAccountRouting({ baseHostname: 'localhost', defaultAccount: 'm365', hostnames: { 'm365.localhost': 'm365' } }, []),
        runtimes: [createTargetRuntime('m365', 'm365')],
      }, m365Dependencies()),
    },
    {
      name: 'refuses to remove the target while it is the default',
      makeManager: async () => {
        const manager = new AccountManager({
          routing: compileAccountRouting({ baseHostname: 'localhost', defaultAccount: 'default', hostnames: { 'default.localhost': 'default', 'm365.localhost': 'm365' } }, ['default']),
          runtimes: [buildAccountRuntime('default', 'alice'), createTargetRuntime('m365', 'm365')],
        }, m365Dependencies())
        await manager.setDefaultAccount('m365')
        return manager
      },
    },
  ])('$name', async ({ makeManager }) => {
    const manager = await makeManager()
    await expect(manager.removeM365Target()).rejects.toMatchObject({ status: 409 })
  })

  test('delegates general removal to the M365 target mutation without nesting the queue', async () => {
    const manager = new AccountManager(buildInitialAccountState(), m365Dependencies())
    await manager.registerM365Target({})
    await manager.removeAccount(' m365 ')
    expect(snapshotNames(manager)).toEqual(['account1', 'default'])
  })

  test('changes the target hostname and broker account', async () => {
    const manager = new AccountManager(buildInitialAccountState(), m365Dependencies())
    await manager.registerM365Target({ account: 'first-account' })
    await manager.configureM365Target({ account: 'second-account', hostname: 'copilot.localhost' })

    const target = manager.getAccountSnapshot().accounts.find(a => a.name === 'm365')
    expect(target?.hostname).toBe('copilot.localhost')
    expect(target?.runtime.auth.mscAuthAccount).toBe('second-account')
  })

  test('publishes a registered target only after its commit and warm-up', async () => {
    const helperDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-m365-warm-up-'))
    const helperExe = path.join(helperDir, 'msc-auth.exe')
    await fs.writeFile(helperExe, 'unused')
    const routedTarget = () => resolveRequestAccountRuntime(new Request('http://m365.localhost/v1/messages'))
    const observed: Array<{ step: string, routed: string | undefined }> = []
    setMscHelperRunner(async () => {
      observed.push({ step: 'warm-up', routed: routedTarget()?.name })
      return { stdout: '', stderr: '[msc-auth] broker unavailable', code: 2 }
    })
    const manager = new AccountManager(
      { ...buildInitialAccountState(), authDefaults: { mscAuthExe: helperExe } },
      m365Dependencies(async (_input, applyRuntime) => {
        applyRuntime()
        observed.push({ step: 'journal', routed: routedTarget()?.name })
      }),
    )
    try {
      await manager.registerM365Target({})
      expect(observed).toEqual([{ step: 'journal', routed: undefined }, { step: 'warm-up', routed: undefined }])
      expect(routedTarget()?.name).toBe('m365')
      expect(routedTarget()?.availability?.status).toBe('unavailable')
    }
    finally {
      await manager.stop()
      await fs.rm(helperDir, { recursive: true, force: true })
    }
  })

  describe('commit failures', () => {
    useCachedConfigIsolation()

    test.each([
      { name: 'registration', registered: false, message: 'Could not register the M365 target.', mutate: (m: AccountManager) => m.registerM365Target({}) },
      { name: 'reconfiguration', registered: true, message: 'Could not update the M365 target.', mutate: (m: AccountManager) => m.configureM365Target({ hostname: 'copilot.localhost' }) },
      { name: 'removal', registered: true, message: 'Could not remove the M365 target.', mutate: (m: AccountManager) => m.removeM365Target() },
    ])('a failed $name leaves the manager, process routing, and files unchanged', async ({ registered, message, mutate }) => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-m365-commit-'))
      const paths = buildAccountProfilePaths(tempDir)
      await writeGitHubCredential('github-default', undefined, paths, 'default')
      const github = buildAccountRuntime('default', 'alice')
      const m365 = createTargetRuntime('m365', 'm365')
      const routingConfig = {
        baseHostname: 'localhost',
        defaultAccount: 'default',
        hostnames: { 'default.localhost': 'default', ...(registered ? { 'm365.localhost': 'm365' } : {}) },
      }
      await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({ accountRouting: routingConfig }))
      const originalConfig = await fs.readFile(paths.CONFIG_PATH, 'utf8')
      const persistence = createAccountManagerPersistence(paths)
      const persistM365Target = persistence.persistM365Target!
      persistence.persistM365Target = (input, applyRuntime) => persistM365Target(input, () => {
        applyRuntime()
        throw new Error('failure inside the journal')
      })
      const manager = new AccountManager({ routing: compileAccountRouting(routingConfig, ['default']), runtimes: registered ? [github, m365] : [github] }, buildAccountManagerDeps({ persistence }))
      const snapshotBefore = manager.getAccountSnapshot().accounts.map(a => [a.name, a.hostname])
      try {
        await expect(mutate(manager)).rejects.toMatchObject({ status: 500, message })
        expect(manager.getAccountSnapshot().accounts.map(a => [a.name, a.hostname])).toEqual(snapshotBefore)
        expect(resolveRequestAccountRuntime(new Request('http://m365.localhost/v1/messages'))).toBe(registered ? m365 : undefined)
        expect(resolveRequestAccountRuntime(new Request('http://copilot.localhost/v1/messages'))).toBeUndefined()
        expect(resolveRequestAccountRuntime(new Request('http://localhost/v1/messages'))).toBe(github)
        expect(await fs.readFile(paths.CONFIG_PATH, 'utf8')).toBe(originalConfig)
        await expect(fs.stat(paths.ACCOUNT_MANAGEMENT_JOURNAL_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      finally {
        await manager.stop()
        await fs.rm(tempDir, { recursive: true, force: true })
      }
    })
  })
})

describe('account routing shared by several processes', () => {
  async function sharedProfile() {
    const { paths, tempDir } = await createPersistedAccountFixture('ghc-proxy-shared-routing-')
    const readRouting = async () => (JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8')) as ConfigFile).accountRouting
    const startProcess = async () => {
      const routing = compileAccountRouting((await readRouting())!, ['default', 'account1'])
      const runtimes = Array.from(routing.kinds, ([name, kind]) => kind === 'm365' ? createTargetRuntime(name, 'm365') : buildAccountRuntime(name, name))
      return new AccountManager({ routing, runtimes }, buildAccountManagerDeps({ persistence: createAccountManagerPersistence(paths) }))
    }
    return { paths, startProcess, readRouting, tempDir }
  }

  beforeEach(() => {
    resetMscTokenCache()
    setMscHelperRunner(async () => ({ stdout: '', stderr: '', code: 2 }))
  })
  afterEach(() => {
    setMscHelperRunner(undefined)
    resetMscTokenCache()
  })

  test('a change in another process keeps the M365 target this process registered', async () => {
    const { startProcess, readRouting, tempDir } = await sharedProfile()
    const current = await startProcess()
    const stale = await startProcess()
    try {
      await current.registerM365Target({})
      await stale.setDefaultAccount('account1')
      expect(await readRouting()).toEqual({
        baseHostname: 'localhost',
        defaultAccount: 'account1',
        hostnames: { 'default.localhost': 'default', 'account1.localhost': 'account1', 'm365.localhost': 'm365' },
      })
    }
    finally {
      await current.stop()
      await stale.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('removing a target elsewhere is not undone by a stale process', async () => {
    const { startProcess, readRouting, tempDir } = await sharedProfile()
    const first = await startProcess()
    try {
      await first.registerM365Target({})
    }
    finally {
      await first.stop()
    }
    const current = await startProcess()
    const stale = await startProcess()
    try {
      await current.removeM365Target()
      await stale.setDefaultAccount('account1')
      expect((await readRouting())?.hostnames).toEqual({ 'default.localhost': 'default', 'account1.localhost': 'account1' })
    }
    finally {
      await current.stop()
      await stale.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('reports a conflicting account addition instead of a generic failure', async () => {
    const { paths, startProcess, tempDir } = await sharedProfile()
    const current = await startProcess()
    const stale = await startProcess()
    try {
      await current.registerM365Target({ hostname: 'shared.localhost' })
      const saved = await fs.readFile(paths.CONFIG_PATH, 'utf8')
      const session = await stale.beginAddAccount({ accountName: 'account2', hostname: 'shared.localhost' })
      expect(await stale.waitForAuthentication(session.id)).toMatchObject({ state: 'failed', message: expect.stringContaining('changed by another ghc-proxy process') })
      expect(await fs.readFile(paths.CONFIG_PATH, 'utf8')).toBe(saved)
      expect((await readGitHubCredentials(paths))?.accounts.account2).toBeUndefined()
    }
    finally {
      await current.stop()
      await stale.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('refuses a change that conflicts with routing saved by another process', async () => {
    const { paths, startProcess, readRouting, tempDir } = await sharedProfile()
    const current = await startProcess()
    const stale = await startProcess()
    try {
      await current.registerM365Target({})
      const saved = await fs.readFile(paths.CONFIG_PATH, 'utf8')
      await expect(stale.registerM365Target({ hostname: 'copilot.localhost' })).rejects.toMatchObject({ status: 409 })
      expect(await fs.readFile(paths.CONFIG_PATH, 'utf8')).toBe(saved)
      expect((await readRouting())?.hostnames['m365.localhost']).toBe('m365')
    }
    finally {
      await current.stop()
      await stale.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })
})
