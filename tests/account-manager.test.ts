import type {
  AccountManagerDependencies,
  AccountManagerPersistence,
} from '~/accounts/manager'

import type { ConfigFile } from '~/lib/config'
import type { AccountRuntime } from '~/state'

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
import { createServer } from '~/server'
import {
  configureAccountRuntimes,
  createAccountRuntime,
  getCurrentAccountName,
  resetAccountRuntimes,
  resolveRequestAccountRuntime,
  runWithAccountRuntime,
} from '~/state'

function runtime(name: string, login: string, token = `github-${name}`): AccountRuntime {
  const value = createAccountRuntime(name)
  value.auth.githubToken = token
  value.auth.copilotToken = `copilot-${name}`
  value.auth.githubLogin = login
  value.auth.githubValidatedAt = 1_000
  value.auth.copilotTokenExpiresAt = Date.now() + 60_000
  value.auth.copilotTokenLastRefreshAt = 2_000
  value.auth.copilotTokenLastRefreshSucceeded = true
  value.models.cacheModels({ object: 'list', data: [] })
  return value
}

function initialState() {
  const defaultRuntime = runtime('default', 'alice')
  const account1Runtime = runtime('account1', 'bob')
  const routing = compileAccountRouting({
    baseHostname: 'localhost',
    defaultAccount: 'default',
    hostnames: {
      'default.localhost': 'default',
      'account1.localhost': 'account1',
    },
  }, ['default', 'account1'])
  return { routing, runtimes: [defaultRuntime, account1Runtime] }
}

function bootstrapState(accountName = 'default') {
  const accountRuntime = runtime(accountName, 'alice')
  const routing = compileAccountRouting({
    baseHostname: 'localhost',
    defaultAccount: accountName,
    hostnames: { 'default-account.localhost': accountName },
  }, [accountName])
  return { routing, runtimes: [accountRuntime], routingEnabled: false }
}

function dependencies(overrides: Partial<AccountManagerDependencies> = {}) {
  const persistence: AccountManagerPersistence = {
    addAccount: async (_input, applyRuntime) => applyRuntime(),
    removeAccount: async (_accountName, _routing, applyRuntime) => applyRuntime(),
    persistRouting: async (_routing, applyRuntime) => applyRuntime(),
  }
  return {
    beginAuthentication: async ({ accountName }: Parameters<AccountManagerDependencies['beginAuthentication']>[0]) => {
      const added = runtime(accountName, 'carol')
      return {
        authorization: {
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device',
          expiresAt: '2026-09-05T12:00:00.000Z',
          pollIntervalSeconds: 5,
        },
        completion: Promise.resolve({
          githubToken: `github-${accountName}`,
          runtime: added,
          stopRefresh: mock(() => {}),
        }),
      }
    },
    createSessionId: () => 'session-1',
    persistence,
    ...overrides,
  } satisfies AccountManagerDependencies
}

beforeEach(() => resetAccountRuntimes())
afterEach(() => resetAccountRuntimes())

describe('AccountManager', () => {
  test('bootstraps the legacy account as default with an editable hostname', async () => {
    const manager = new AccountManager(bootstrapState(), dependencies())

    expect(manager.getRoutingSummary()).toEqual({
      baseHostname: 'localhost',
      defaultAccount: 'default',
      routingEnabled: false,
    })
    expect(manager.getAccountSnapshot().accounts).toEqual([
      expect.objectContaining({
        name: 'default',
        hostname: 'default-account.localhost',
        isDefault: true,
      }),
    ])
    await expect(manager.beginAddAccount({
      accountName: 'account1',
      hostname: 'account1.localhost',
    })).rejects.toMatchObject({ status: 409 })

    await manager.bootstrapAccountRouting('personal.localhost')

    expect(manager.getRoutingSummary()).toEqual({
      baseHostname: 'localhost',
      defaultAccount: 'default',
      routingEnabled: true,
    })
    expect(resolveRequestAccountRuntime(new Request('http://localhost/token'))?.name)
      .toBe('default')
    expect(resolveRequestAccountRuntime(new Request('http://personal.localhost/token'))?.name)
      .toBe('default')
    expect(resolveRequestAccountRuntime(new Request('http://default-account.localhost/token')))
      .toBeUndefined()
  })

  test('failed legacy bootstrap restores routing-disabled behavior', async () => {
    const manager = new AccountManager(bootstrapState(), dependencies({
      persistence: {
        addAccount: async (_input, applyRuntime) => applyRuntime(),
        removeAccount: async (_accountName, _routing, applyRuntime) => applyRuntime(),
        persistRouting: async (_routing, applyRuntime) => {
          applyRuntime()
          throw new Error('disk failure')
        },
      },
    }))

    await expect(manager.bootstrapAccountRouting('personal.localhost')).rejects.toThrow(
      'Could not enable named-account routing.',
    )

    expect(manager.getRoutingSummary().routingEnabled).toBe(false)
    expect(resolveRequestAccountRuntime(new Request('http://arbitrary.example/token'))?.name)
      .toBe('default')
  })

  test('hot-enables exact routing through the Dashboard bootstrap endpoint', async () => {
    const manager = new AccountManager(bootstrapState(), dependencies())
    const app = createServer({ accountManager: manager })

    expect((await app.handle(new Request('http://unknown.localhost/'))).status)
      .toBe(200)

    const bootstrap = await app.handle(new Request(
      'http://localhost/dashboard/api/accounts/bootstrap',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'origin': 'http://localhost',
        },
        body: JSON.stringify({ hostname: 'personal.localhost' }),
      },
    ))

    expect(bootstrap.status).toBe(200)
    expect(await bootstrap.json()).toMatchObject({ routingEnabled: true })
    expect((await app.handle(new Request('http://unknown.localhost/'))).status)
      .toBe(421)
    expect(await (await app.handle(new Request('http://personal.localhost/token'))).json())
      .toEqual({ token: 'copilot-default' })
  })

  test('publishes the table it owns when constructed', () => {
    const account1 = runtime('account1', 'bob')
    const routing = compileAccountRouting({
      baseHostname: 'localhost',
      defaultAccount: 'default',
      hostnames: { 'default.localhost': 'default', 'account1.localhost': 'account1' },
    }, ['default', 'account1'])

    const manager = new AccountManager({ routing, runtimes: [runtime('default', 'alice'), account1] }, dependencies())

    expect(manager.getAccountSnapshot().accounts.find(account => account.name === 'account1')?.hostname)
      .toBe('account1.localhost')
    expect(resolveRequestAccountRuntime(new Request('http://account1.localhost/token'))).toBe(account1)
  })

  test('lists routed account descriptors and stable dedicated hostnames', () => {
    const state = initialState()
    const manager = new AccountManager(state, dependencies())

    const { accounts, routing } = manager.getAccountSnapshot()

    expect(accounts.map(account => ({
      name: account.name,
      hostname: account.hostname,
      isDefault: account.isDefault,
      login: account.runtime.auth.githubLogin,
    }))).toEqual([
      { name: 'account1', hostname: 'account1.localhost', isDefault: false, login: 'bob' },
      { name: 'default', hostname: 'default.localhost', isDefault: true, login: 'alice' },
    ])
    expect(routing).toEqual({
      baseHostname: 'localhost',
      defaultAccount: 'default',
      routingEnabled: true,
    })
  })

  test('adds an authenticated account only after persistence and installs its exact route', async () => {
    const state = initialState()
    const addAccount = mock(async (_input, applyRuntime: () => void) => applyRuntime())
    const manager = new AccountManager(state, dependencies({
      persistence: {
        addAccount,
        removeAccount: async (_accountName, _routing, applyRuntime) => applyRuntime(),
        persistRouting: async (_routing, applyRuntime) => applyRuntime(),
      },
    }))

    const session = await manager.beginAddAccount({
      accountName: 'account2',
      hostname: 'account2.localhost',
    })
    const completed = await manager.waitForAuthentication(session.id)

    expect(session).toMatchObject({
      id: 'session-1',
      state: 'pending',
      accountName: 'account2',
      hostname: 'account2.localhost',
      authorization: { userCode: 'ABCD-1234' },
    })
    expect(JSON.stringify(session)).not.toContain('github-account2')
    expect(completed).toMatchObject({ state: 'succeeded' })
    expect(addAccount).toHaveBeenCalledTimes(1)
    expect(resolveRequestAccountRuntime(new Request('http://account2.localhost/token'))?.name)
      .toBe('account2')
    expect(resolveRequestAccountRuntime(new Request('http://unknown.localhost/token')))
      .toBeUndefined()
  })

  test('authentication failure does not persist or install an account', async () => {
    const state = initialState()
    const addAccount = mock(async (_input, applyRuntime: () => void) => applyRuntime())
    const manager = new AccountManager(state, dependencies({
      beginAuthentication: async () => ({
        authorization: {
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device',
          expiresAt: '2026-09-05T12:00:00.000Z',
          pollIntervalSeconds: 5,
        },
        completion: Promise.reject(new Error('raw secret upstream failure')),
      }),
      persistence: {
        addAccount,
        removeAccount: async (_accountName, _routing, applyRuntime) => applyRuntime(),
        persistRouting: async (_routing, applyRuntime) => applyRuntime(),
      },
    }))

    const session = await manager.beginAddAccount({
      accountName: 'account2',
      hostname: 'account2.localhost',
    })
    const failed = await manager.waitForAuthentication(session.id)

    expect(failed).toMatchObject({
      state: 'failed',
      message: 'Account authentication failed.',
    })
    expect(JSON.stringify(failed)).not.toContain('raw secret')
    expect(addAccount).not.toHaveBeenCalled()
    expect(resolveRequestAccountRuntime(new Request('http://account2.localhost/token')))
      .toBeUndefined()
  })

  test('persistence failure stops refresh and leaves routing unchanged', async () => {
    const state = initialState()
    const stopRefresh = mock(() => {})
    const manager = new AccountManager(state, dependencies({
      beginAuthentication: async () => ({
        authorization: {
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device',
          expiresAt: '2026-09-05T12:00:00.000Z',
          pollIntervalSeconds: 5,
        },
        completion: Promise.resolve({
          githubToken: 'private-token',
          runtime: runtime('account2', 'carol', 'private-token'),
          stopRefresh,
        }),
      }),
      persistence: {
        addAccount: async () => {
          throw new Error('disk failed with private-token')
        },
        persistRouting: async (_routing, applyRuntime) => applyRuntime(),
        removeAccount: async (_accountName, _routing, applyRuntime) => applyRuntime(),
      },
    }))

    const session = await manager.beginAddAccount({
      accountName: 'account2',
      hostname: 'account2.localhost',
    })
    const failed = await manager.waitForAuthentication(session.id)

    expect(failed).toMatchObject({
      state: 'failed',
      message: 'Account authentication failed.',
    })
    expect(stopRefresh).toHaveBeenCalledTimes(1)
    expect(resolveRequestAccountRuntime(new Request('http://account2.localhost/token')))
      .toBeUndefined()
  })

  test('switches the base hostname without changing dedicated hostname routes', async () => {
    const state = initialState()
    const manager = new AccountManager(state, dependencies())

    await manager.setDefaultAccount('account1')

    expect(resolveRequestAccountRuntime(new Request('http://localhost/token'))?.name)
      .toBe('account1')
    expect(resolveRequestAccountRuntime(new Request('http://default.localhost/token'))?.name)
      .toBe('default')
    expect(resolveRequestAccountRuntime(new Request('http://account1.localhost/token'))?.name)
      .toBe('account1')
  })

  test('failed default persistence preserves the previous default', async () => {
    const state = initialState()
    const manager = new AccountManager(state, dependencies({
      persistence: {
        addAccount: async (_input, applyRuntime) => applyRuntime(),
        removeAccount: async (_accountName, _routing, applyRuntime) => applyRuntime(),
        persistRouting: async () => {
          throw new Error('disk failure')
        },
      },
    }))

    await expect(manager.setDefaultAccount('account1')).rejects.toThrow(
      'Could not switch the default account.',
    )
    expect(resolveRequestAccountRuntime(new Request('http://localhost/token'))?.name)
      .toBe('default')
  })

  test('rejects duplicate names and hostnames while another authentication is pending', async () => {
    const state = initialState()
    let finish!: (value: {
      githubToken: string
      runtime: AccountRuntime
      stopRefresh: () => void
    }) => void
    const completion = new Promise<{
      githubToken: string
      runtime: AccountRuntime
      stopRefresh: () => void
    }>((resolve) => {
      finish = resolve
    })
    const manager = new AccountManager(state, dependencies({
      beginAuthentication: async () => ({
        authorization: {
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device',
          expiresAt: '2026-09-05T12:00:00.000Z',
          pollIntervalSeconds: 5,
        },
        completion,
      }),
    }))

    const session = await manager.beginAddAccount({
      accountName: 'account2',
      hostname: 'account2.localhost',
    })
    await expect(manager.beginAddAccount({
      accountName: 'account2',
      hostname: 'other.localhost',
    })).rejects.toThrow('already exists or is being authenticated')
    await expect(manager.beginAddAccount({
      accountName: 'other',
      hostname: 'account2.localhost',
    })).rejects.toThrow('already configured or reserved')
    await expect(manager.removeAccount('account2')).rejects.toMatchObject({ status: 409 })
    expect(manager.getAuthenticationSession(session.id)?.state).toBe('pending')

    finish({
      githubToken: 'github-account2',
      runtime: runtime('account2', 'carol'),
      stopRefresh: () => {},
    })
    await manager.waitForAuthentication(session.id)
  })

  test('rejects an invalid GHE tenant before starting authentication', async () => {
    const state = initialState()
    const beginAuthentication = mock(dependencies().beginAuthentication)
    const manager = new AccountManager(state, dependencies({ beginAuthentication }))

    await expect(manager.beginAddAccount({
      accountName: 'account2',
      hostname: 'account2.localhost',
      gheDomain: 'github.example.com',
    })).rejects.toThrow('Invalid GHE tenant.')
    expect(beginAuthentication).not.toHaveBeenCalled()
  })

  test('rejects the reserved M365 account name before starting authentication', async () => {
    const state = initialState()
    const beginAuthentication = mock(dependencies().beginAuthentication)
    const manager = new AccountManager(state, dependencies({ beginAuthentication }))

    await expect(manager.beginAddAccount({
      accountName: 'm365',
      hostname: 'm365.localhost',
    })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('reserved for the Microsoft 365 gateway'),
    })
    expect(beginAuthentication).not.toHaveBeenCalled()
  })

  test('rejects the reserved M365 account name after trimming', async () => {
    const beginAuthentication = mock(dependencies().beginAuthentication)
    const manager = new AccountManager(initialState(), dependencies({ beginAuthentication }))

    await expect(manager.beginAddAccount({
      accountName: ' m365 ',
      hostname: 'm365.localhost',
    })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('reserved for the Microsoft 365 gateway'),
    })
    expect(beginAuthentication).not.toHaveBeenCalled()
  })

  test('keeps a differently cased M365 name as a distinct GitHub account', async () => {
    const manager = new AccountManager(initialState(), dependencies())

    const session = await manager.beginAddAccount({
      accountName: 'M365',
      hostname: 'upper.localhost',
    })
    const completed = await manager.waitForAuthentication(session.id)

    expect(completed).toMatchObject({ state: 'succeeded' })
    expect(resolveRequestAccountRuntime(new Request('http://upper.localhost/token'))?.name)
      .toBe('M365')
  })

  test('does not replace a stored account that is not currently routed', async () => {
    const state = initialState()
    const beginAuthentication = mock(dependencies().beginAuthentication)
    const manager = new AccountManager({
      ...state,
      knownAccountNames: ['default', 'account1', 'stored-only'],
    }, dependencies({ beginAuthentication }))

    await expect(manager.beginAddAccount({
      accountName: 'stored-only',
      hostname: 'stored.localhost',
    })).rejects.toThrow('already exists or is being authenticated')
    expect(beginAuthentication).not.toHaveBeenCalled()
  })

  test('persists an added account and default switch for restart without raw tokens', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-account-manager-'))
    const paths = {
      ACCOUNT_MANAGEMENT_JOURNAL_PATH: path.join(tempDir, 'account-management-transaction.json'),
      APP_DIR: tempDir,
      CONFIG_PATH: path.join(tempDir, 'config.json'),
      CONFIG_MIGRATION_BACKUP_PATH: path.join(tempDir, 'config.json.github-token-migration.bak'),
      CREDENTIALS_PATH: path.join(tempDir, 'credentials.json'),
    }
    try {
      await writeGitHubCredential('github-default', undefined, paths, 'default')
      await writeGitHubCredential('github-account1', undefined, paths, 'account1')
      const state = initialState()
      await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({
        accountRouting: {
          baseHostname: state.routing.baseHostname,
          defaultAccount: state.routing.defaultAccount,
          hostnames: Object.fromEntries(state.routing.hostnames),
        },
      }))
      const manager = new AccountManager(state, dependencies({
        persistence: createAccountManagerPersistence(paths),
      }))

      const session = await manager.beginAddAccount({
        accountName: 'account2',
        hostname: 'account2.localhost',
      })
      expect(await manager.waitForAuthentication(session.id)).toMatchObject({
        state: 'succeeded',
      })
      await manager.setDefaultAccount('account2')

      const configContent = await fs.readFile(paths.CONFIG_PATH, 'utf8')
      const credentialsContent = await fs.readFile(paths.CREDENTIALS_PATH, 'utf8')
      const config = JSON.parse(configContent) as {
        accountRouting: {
          baseHostname: string
          defaultAccount: string
          hostnames: Record<string, string>
        }
      }
      const credentials = await readGitHubCredentials(paths)
      expect(config.accountRouting).toEqual({
        baseHostname: 'localhost',
        defaultAccount: 'account2',
        hostnames: {
          'default.localhost': 'default',
          'account1.localhost': 'account1',
          'account2.localhost': 'account2',
        },
      })
      expect(credentials?.accounts.account2).toMatchObject({
        accountName: 'account2',
        githubToken: 'github-account2',
      })
      expect(credentialsContent).not.toContain('github-account2')
      expect(configContent).not.toContain('github-account2')

      const restartedRouting = compileAccountRouting(
        config.accountRouting,
        Object.keys(credentials!.accounts),
      )
      configureAccountRuntimes(restartedRouting, [
        runtime('default', 'alice'),
        runtime('account1', 'bob'),
        runtime('account2', 'carol'),
      ])
      expect(resolveRequestAccountRuntime(new Request('http://localhost/token'))?.name)
        .toBe('account2')
      expect(resolveRequestAccountRuntime(new Request('http://default.localhost/token'))?.name)
        .toBe('default')
      expect(resolveRequestAccountRuntime(new Request('http://account1.localhost/token'))?.name)
        .toBe('account1')
      expect(resolveRequestAccountRuntime(new Request('http://account2.localhost/token'))?.name)
        .toBe('account2')
    }
    finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('keeps Dashboard mutations and routed HTTP identities consistent end to end', async () => {
    const state = initialState()
    const manager = new AccountManager(state, dependencies())
    const app = createServer({ accountManager: manager })

    const startResponse = await app.handle(new Request(
      'http://localhost/dashboard/api/accounts',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'origin': 'http://localhost',
        },
        body: JSON.stringify({
          accountName: 'account2',
          hostname: 'account2.localhost',
        }),
      },
    ))
    const authentication = await startResponse.json() as {
      authentication: { id: string }
    }
    await manager.waitForAuthentication(authentication.authentication.id)

    const account2 = await app.handle(new Request('http://account2.localhost/token'))
    const unknown = await app.handle(new Request('http://unknown.localhost/token'))
    const switchResponse = await app.handle(new Request(
      'http://localhost/dashboard/api/accounts/default',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'origin': 'http://localhost',
        },
        body: JSON.stringify({ accountName: 'account2' }),
      },
    ))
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
    const state = initialState()
    const manager = new AccountManager(state, dependencies())
    const app = createServer({ accountManager: manager }).get('/__delayed-account', async () => {
      await Bun.sleep(20)
      return getCurrentAccountName()
    })

    const inFlight = Promise.resolve(
      app.handle(new Request('http://localhost/__delayed-account')),
    )
    await Bun.sleep(1)
    await manager.setDefaultAccount('account1')

    expect(await (await inFlight).text()).toBe('default')
    expect(await (await app.handle(new Request('http://localhost/token'))).json())
      .toEqual({ token: 'copilot-account1' })
  })

  test('bounds retained authentication sessions by evicting settled entries', async () => {
    const state = initialState()
    let nextSessionId = 0
    const manager = new AccountManager(state, dependencies({
      beginAuthentication: async ({ accountName }) => ({
        authorization: {
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device',
          expiresAt: '2026-09-05T12:00:00.000Z',
          pollIntervalSeconds: 5,
        },
        completion: Promise.resolve({
          githubToken: `github-${accountName}`,
          runtime: runtime(accountName, `${accountName}-user`),
          stopRefresh: () => {},
        }),
      }),
      createSessionId: () => `session-${++nextSessionId}`,
    }))

    for (let index = 0; index < 33; index++) {
      const session = await manager.beginAddAccount({
        accountName: `added-${index}`,
        hostname: `added-${index}.localhost`,
      })
      await manager.waitForAuthentication(session.id)
    }

    expect(manager.getAuthenticationSession('session-1')).toBeUndefined()
    expect(manager.getAuthenticationSession('session-33')).toMatchObject({
      state: 'succeeded',
    })
  })

  test('rejects authentication starts beyond the concurrent session limit', async () => {
    const state = initialState()
    let beginCalls = 0
    let nextSessionId = 0
    let releaseStarts!: () => void
    const startsBlocked = new Promise<void>((resolve) => {
      releaseStarts = resolve
    })
    const manager = new AccountManager(state, dependencies({
      beginAuthentication: async () => {
        beginCalls++
        if (beginCalls <= 32) {
          await startsBlocked
        }
        return {
          authorization: {
            userCode: 'ABCD-1234',
            verificationUri: 'https://github.com/login/device',
            expiresAt: '2026-09-05T12:00:00.000Z',
            pollIntervalSeconds: 5,
          },
          completion: Promise.reject(new Error('cancelled')),
        }
      },
      createSessionId: () => `session-${++nextSessionId}`,
    }))
    const pending = Array.from({ length: 32 }, (_, index) =>
      manager.beginAddAccount({
        accountName: `pending-${index}`,
        hostname: `pending-${index}.localhost`,
      }))
    await Promise.resolve()

    try {
      await expect(manager.beginAddAccount({
        accountName: 'overflow',
        hostname: 'overflow.localhost',
      })).rejects.toMatchObject({ status: 429 })
      expect(beginCalls).toBe(32)
    }
    finally {
      releaseStarts()
      await Promise.allSettled(pending)
      await manager.stop()
    }
  })

  test('aborts and waits for authentication that is still starting during shutdown', async () => {
    const state = initialState()
    let releaseDeviceCode!: () => void
    let signal: AbortSignal | undefined
    const beginAuthentication = mock(async (options: Parameters<AccountManagerDependencies['beginAuthentication']>[0]) => {
      signal = options.signal
      await new Promise<void>((resolve) => {
        releaseDeviceCode = resolve
      })
      options.signal?.throwIfAborted()
      throw new Error('unreachable')
    })
    const manager = new AccountManager(state, dependencies({ beginAuthentication }))

    const adding = manager.beginAddAccount({
      accountName: 'account2',
      hostname: 'account2.localhost',
    })
    await Promise.resolve()
    const stopping = manager.stop()

    expect(signal?.aborted).toBe(true)
    releaseDeviceCode()
    await expect(adding).rejects.toThrow('shutting down')
    await stopping
  })

  test('aborts pending authentication and runs existing refresh cleanup on shutdown', async () => {
    const state = initialState()
    const cleanupDefault = mock(() => {})
    const cleanupAccount1 = mock(() => {})
    const manager = new AccountManager({
      ...state,
      refreshCleanups: new Map([
        ['default', cleanupDefault],
        ['account1', cleanupAccount1],
      ]),
    }, dependencies({
      beginAuthentication: async options => ({
        authorization: {
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device',
          expiresAt: '2026-09-05T12:00:00.000Z',
          pollIntervalSeconds: 5,
        },
        completion: new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            'abort',
            () => reject(options.signal?.reason),
            { once: true },
          )
        }),
      }),
    }))
    const session = await manager.beginAddAccount({
      accountName: 'account2',
      hostname: 'account2.localhost',
    })

    await manager.stop()

    expect(manager.getAuthenticationSession(session.id)).toMatchObject({
      state: 'failed',
    })
    expect(cleanupDefault).toHaveBeenCalledTimes(1)
    expect(cleanupAccount1).toHaveBeenCalledTimes(1)
  })
})

describe('account removal', () => {
  let savedConfig: ConfigFile

  beforeEach(() => {
    savedConfig = structuredClone(getCachedConfig())
  })

  afterEach(() => {
    const config = getCachedConfig()
    for (const key of Object.keys(config)) {
      Reflect.deleteProperty(config, key)
    }
    Object.assign(config, savedConfig)
  })

  async function persistedFixture() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-account-removal-'))
    const paths = {
      ACCOUNT_MANAGEMENT_JOURNAL_PATH: path.join(tempDir, 'account-management-transaction.json'),
      CONFIG_PATH: path.join(tempDir, 'config.json'),
      CONFIG_MIGRATION_BACKUP_PATH: path.join(tempDir, 'config.json.github-token-migration.bak'),
      CREDENTIALS_PATH: path.join(tempDir, 'credentials.json'),
    }
    const state = initialState()
    await writeGitHubCredential('github-account1', undefined, paths, 'account1')
    await writeGitHubCredential('github-default', undefined, paths, 'default')
    await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({
      smallModel: 'unchanged-model',
      m365: { account: 'unchanged-broker' },
      accountRouting: {
        baseHostname: state.routing.baseHostname,
        defaultAccount: state.routing.defaultAccount,
        hostnames: Object.fromEntries(state.routing.hostnames),
      },
    }))
    return { paths, state, tempDir }
  }

  test('deletes routing and credentials together, preserves in-flight ownership, and cleans up only after commit', async () => {
    const { paths, state, tempDir } = await persistedFixture()
    const cleanupDefault = mock(() => {})
    const cleanupAccount1 = mock(() => {})
    const manager = new AccountManager({
      ...state,
      refreshCleanups: new Map([['default', cleanupDefault], ['account1', cleanupAccount1]]),
    }, dependencies({ persistence: createAccountManagerPersistence(paths) }))
    const { promise: waiting, resolve: release } = Promise.withResolvers<void>()
    const { promise: entered, resolve: started } = Promise.withResolvers<void>()
    const removedRuntime = state.runtimes[1]!
    const inFlight = runWithAccountRuntime(removedRuntime, async () => {
      started()
      await waiting
      return getCurrentAccountName()
    })
    try {
      await entered
      await manager.removeAccount(' account1 ')

      expect(manager.getAccountSnapshot().accounts.map(account => account.name)).toEqual(['default'])
      expect(resolveRequestAccountRuntime(new Request('http://account1.localhost/token'))).toBeUndefined()
      expect(resolveRequestAccountRuntime(new Request('http://default.localhost/token'))).toBe(state.runtimes[0])
      expect(removedRuntime.auth.githubToken).toBe('github-account1')
      const credentials = await readGitHubCredentials(paths)
      expect(credentials?.activeAccount).toBe('default')
      expect(Object.keys(credentials!.accounts)).toEqual(['default'])
      const config = JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8')) as Record<string, unknown>
      expect(config).toEqual({
        smallModel: 'unchanged-model',
        m365: { account: 'unchanged-broker' },
        accountRouting: {
          baseHostname: 'localhost',
          defaultAccount: 'default',
          hostnames: { 'default.localhost': 'default' },
        },
      })
      await expect(fs.stat(paths.ACCOUNT_MANAGEMENT_JOURNAL_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(cleanupAccount1).toHaveBeenCalledTimes(1)
      expect(cleanupDefault).not.toHaveBeenCalled()
      release()
      expect(await inFlight).toBe('account1')

      const session = await manager.beginAddAccount({ accountName: 'account1', hostname: 'account1.localhost' })
      expect(await manager.waitForAuthentication(session.id)).toMatchObject({ state: 'succeeded' })
      await manager.stop()
      expect(cleanupAccount1).toHaveBeenCalledTimes(1)
      expect(cleanupDefault).toHaveBeenCalledTimes(1)
    }
    finally {
      release()
      await inFlight
      await manager.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('protects the default and only target and rejects missing or stopped accounts', async () => {
    const manager = new AccountManager(initialState(), dependencies())
    await expect(manager.removeAccount('missing')).rejects.toMatchObject({ status: 404 })
    await expect(manager.removeAccount('default')).rejects.toMatchObject({ status: 409 })
    await expect(manager.removeAccount('invalid/name')).rejects.toMatchObject({ status: 400 })
    await manager.removeAccount('account1')
    await expect(manager.removeAccount('default')).rejects.toMatchObject({ status: 409 })
    await manager.stop()
    await expect(manager.removeAccount('default')).rejects.toMatchObject({ status: 503 })
    await expect(manager.removeAccount('m365')).rejects.toMatchObject({ status: 503 })
  })

  for (const failure of ['runtime apply', 'journal commit'] as const) {
    test(`rolls back files and live routing when ${failure} fails after runtime apply`, async () => {
      const { paths, state, tempDir } = await persistedFixture()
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
        if (failure === 'runtime apply') {
          throw new Error('failure after runtime apply')
        }
      })
      const manager = new AccountManager({
        ...state,
        refreshCleanups: new Map([['account1', cleanup]]),
      }, dependencies({ persistence }))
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
        expect(manager.getAccountSnapshot().accounts.map(account => account.name)).toEqual(['account1', 'default'])
        expect(cleanup).not.toHaveBeenCalled()
        await expect(manager.beginAddAccount({ accountName: 'account1', hostname: 'other.localhost' }))
          .rejects
          .toMatchObject({ status: 409 })
        await expect(fs.stat(paths.ACCOUNT_MANAGEMENT_JOURNAL_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      finally {
        removeSpy?.mockRestore()
        await manager.stop()
        await fs.rm(tempDir, { recursive: true, force: true })
      }
      expect(cleanup).toHaveBeenCalledTimes(1)
    })
  }

  test('removes every persisted hostname alias for the deleted account', async () => {
    const { paths, state, tempDir } = await persistedFixture()
    try {
      await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({
        accountRouting: {
          baseHostname: state.routing.baseHostname,
          defaultAccount: state.routing.defaultAccount,
          hostnames: {
            ...Object.fromEntries(state.routing.hostnames),
            'alias.localhost': 'account1',
          },
        },
      }))
      await createAccountManagerPersistence(paths).removeAccount('account1', {
        previous: {
          baseHostname: state.routing.baseHostname,
          defaultAccount: state.routing.defaultAccount,
          hostnames: Object.fromEntries(state.routing.hostnames),
        },
        next: {
          baseHostname: state.routing.baseHostname,
          defaultAccount: state.routing.defaultAccount,
          hostnames: { 'default.localhost': 'default' },
        },
      }, () => {})
      expect((await readGitHubCredentials(paths))?.accounts.account1).toBeUndefined()
      const config = JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8')) as {
        accountRouting: { hostnames: Record<string, string> }
      }
      expect(Object.values(config.accountRouting.hostnames)).not.toContain('account1')
    }
    finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('removes the last GitHub credential when M365 is the surviving default', async () => {
    const { paths, tempDir } = await persistedFixture()
    const m365 = createTargetRuntime('m365', 'm365', { mscAuthAccount: 'unchanged-broker' })
    const github = runtime('account1', 'bob')
    const routingConfig = {
      baseHostname: 'localhost',
      defaultAccount: 'm365',
      hostnames: { 'account1.localhost': 'account1', 'm365.localhost': 'm365' },
    }
    const routing = compileAccountRouting(routingConfig, ['account1'])
    const manager = new AccountManager({ routing, runtimes: [github, m365] }, dependencies({
      persistence: createAccountManagerPersistence(paths),
    }))
    try {
      await fs.rm(paths.CREDENTIALS_PATH)
      await writeGitHubCredential('github-account1', undefined, paths, 'account1')
      await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({
        accountRouting: routingConfig,
        m365: { account: 'unchanged-broker' },
      }))

      await manager.removeAccount('account1')

      expect(await readGitHubCredentials(paths)).toBeUndefined()
      expect(manager.getAccountSnapshot().accounts.map(account => account.name)).toEqual(['m365'])
      expect(resolveRequestAccountRuntime(new Request('http://localhost/token'))).toBe(m365)
      expect(m365.auth.mscAuthAccount).toBe('unchanged-broker')
      const persisted = JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8')) as {
        accountRouting: typeof routingConfig
        m365: { account: string }
      }
      expect(persisted.m365.account).toBe('unchanged-broker')
      const restarted = compileAccountRouting(persisted.accountRouting, [])
      configureAccountRuntimes(restarted, [m365])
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
    return dependencies({
      persistence: {
        addAccount: async (_input, applyRuntime) => applyRuntime(),
        removeAccount: async (_accountName, _routing, applyRuntime) => applyRuntime(),
        persistRouting: async (_routing, applyRuntime) => applyRuntime(),
        persistM365Target: persistM365Target
          ?? (async (_input, applyRuntime) => applyRuntime()),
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
    const manager = new AccountManager(initialState(), m365Dependencies())

    await manager.registerM365Target({ account: 'home-account' })

    const snapshot = manager.getAccountSnapshot()
    expect(snapshot.accounts.map(account => account.name)).toEqual(['account1', 'default', 'm365'])
    expect(snapshot.accounts.find(account => account.name === 'm365')?.hostname)
      .toBe('m365.localhost')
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
      const manager = new AccountManager(
        { ...initialState(), authDefaults: { mscAuthAccount: cli } },
        m365Dependencies(),
      )

      await manager.registerM365Target({ account: input })

      const target = manager.getAccountSnapshot().accounts.find(account => account.name === 'm365')
      expect(target?.runtime.auth.mscAuthAccount).toBe(expected)
    })

    test('clearing the Dashboard account returns to --msc-auth-account', async () => {
      const manager = new AccountManager(
        { ...initialState(), authDefaults: { mscAuthAccount: 'cli-account' } },
        m365Dependencies(),
      )
      await manager.registerM365Target({ account: 'dashboard-account' })

      await manager.configureM365Target({ account: null })

      const target = manager.getAccountSnapshot().accounts.find(account => account.name === 'm365')
      expect(target?.runtime.auth.mscAuthAccount).toBe('cli-account')
    })
  })

  test('refuses a duplicate registration', async () => {
    const manager = new AccountManager(initialState(), m365Dependencies())
    await manager.registerM365Target({})

    await expect(manager.registerM365Target({})).rejects.toMatchObject({ status: 409 })
  })

  test('leaves the live targets unchanged when persistence fails', async () => {
    const manager = new AccountManager(initialState(), m365Dependencies(async () => {
      throw new Error('disk full')
    }))

    await expect(manager.registerM365Target({})).rejects.toMatchObject({ status: 500 })
    expect(manager.getAccountSnapshot().accounts.map(account => account.name))
      .toEqual(['account1', 'default'])
  })

  test('refuses a hostname that already reaches another account', async () => {
    const manager = new AccountManager(initialState(), m365Dependencies())

    await expect(manager.registerM365Target({ hostname: 'account1.localhost' }))
      .rejects
      .toMatchObject({ status: 409 })
    expect(manager.getAccountSnapshot().accounts.map(account => account.name))
      .toEqual(['account1', 'default'])
  })

  test('refuses to remove the only target', async () => {
    const onlyTarget = createTargetRuntime('m365', 'm365')
    const manager = new AccountManager({
      routing: compileAccountRouting({
        baseHostname: 'localhost',
        defaultAccount: 'm365',
        hostnames: { 'm365.localhost': 'm365' },
      }, []),
      runtimes: [onlyTarget],
    }, m365Dependencies())

    await expect(manager.removeM365Target()).rejects.toMatchObject({ status: 409 })
  })

  test('refuses to remove the target while it is the default', async () => {
    const github = runtime('default', 'alice')
    const m365 = createTargetRuntime('m365', 'm365')
    const manager = new AccountManager({
      routing: compileAccountRouting({
        baseHostname: 'localhost',
        defaultAccount: 'default',
        hostnames: {
          'default.localhost': 'default',
          'm365.localhost': 'm365',
        },
      }, ['default']),
      runtimes: [github, m365],
    }, m365Dependencies())
    await manager.setDefaultAccount('m365')

    await expect(manager.removeM365Target()).rejects.toMatchObject({ status: 409 })
  })

  test('delegates general removal to the M365 target mutation without nesting the queue', async () => {
    const manager = new AccountManager(initialState(), m365Dependencies())
    await manager.registerM365Target({})

    await manager.removeAccount(' m365 ')

    expect(manager.getAccountSnapshot().accounts.map(account => account.name))
      .toEqual(['account1', 'default'])
  })

  test('changes the target hostname and broker account', async () => {
    const manager = new AccountManager(initialState(), m365Dependencies())
    await manager.registerM365Target({ account: 'first-account' })

    await manager.configureM365Target({
      account: 'second-account',
      hostname: 'copilot.localhost',
    })

    const target = manager.getAccountSnapshot().accounts.find(account => account.name === 'm365')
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
      { ...initialState(), authDefaults: { mscAuthExe: helperExe } },
      m365Dependencies(async (_input, applyRuntime) => {
        applyRuntime()
        observed.push({ step: 'journal', routed: routedTarget()?.name })
      }),
    )
    try {
      await manager.registerM365Target({})

      expect(observed).toEqual([
        { step: 'journal', routed: undefined },
        { step: 'warm-up', routed: undefined },
      ])
      expect(routedTarget()?.name).toBe('m365')
      expect(routedTarget()?.availability?.status).toBe('unavailable')
    }
    finally {
      await manager.stop()
      await fs.rm(helperDir, { recursive: true, force: true })
    }
  })

  describe('commit failures', () => {
    let savedConfig: ConfigFile

    beforeEach(() => {
      savedConfig = structuredClone(getCachedConfig())
    })

    afterEach(() => {
      const config = getCachedConfig()
      for (const key of Object.keys(config)) {
        Reflect.deleteProperty(config, key)
      }
      Object.assign(config, savedConfig)
    })

    const cases = [
      {
        name: 'registration',
        registered: false,
        message: 'Could not register the M365 target.',
        mutate: (manager: AccountManager) => manager.registerM365Target({}),
      },
      {
        name: 'reconfiguration',
        registered: true,
        message: 'Could not update the M365 target.',
        mutate: (manager: AccountManager) => manager.configureM365Target({ hostname: 'copilot.localhost' }),
      },
      {
        name: 'removal',
        registered: true,
        message: 'Could not remove the M365 target.',
        mutate: (manager: AccountManager) => manager.removeM365Target(),
      },
    ]

    for (const { name, registered, message, mutate } of cases) {
      test(`a failed ${name} leaves the manager, process routing, and files unchanged`, async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-m365-commit-'))
        const paths = {
          ACCOUNT_MANAGEMENT_JOURNAL_PATH: path.join(tempDir, 'account-management-transaction.json'),
          CONFIG_PATH: path.join(tempDir, 'config.json'),
          CONFIG_MIGRATION_BACKUP_PATH: path.join(tempDir, 'config.json.github-token-migration.bak'),
          CREDENTIALS_PATH: path.join(tempDir, 'credentials.json'),
        }
        await writeGitHubCredential('github-default', undefined, paths, 'default')
        const github = runtime('default', 'alice')
        const m365 = createTargetRuntime('m365', 'm365')
        const routingConfig = {
          baseHostname: 'localhost',
          defaultAccount: 'default',
          hostnames: {
            'default.localhost': 'default',
            ...(registered ? { 'm365.localhost': 'm365' } : {}),
          },
        }
        const routing = compileAccountRouting(routingConfig, ['default'])
        const runtimes = registered ? [github, m365] : [github]
        await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({ accountRouting: routingConfig }))
        const originalConfig = await fs.readFile(paths.CONFIG_PATH, 'utf8')
        const persistence = createAccountManagerPersistence(paths)
        const persistM365Target = persistence.persistM365Target!
        persistence.persistM365Target = (input, applyRuntime) => persistM365Target(input, () => {
          applyRuntime()
          throw new Error('failure inside the journal')
        })
        const manager = new AccountManager({ routing, runtimes }, dependencies({ persistence }))
        const snapshotBefore = manager.getAccountSnapshot().accounts.map(account => [account.name, account.hostname])
        try {
          await expect(mutate(manager)).rejects.toMatchObject({ status: 500, message })

          expect(manager.getAccountSnapshot().accounts.map(account => [account.name, account.hostname]))
            .toEqual(snapshotBefore)
          expect(resolveRequestAccountRuntime(new Request('http://m365.localhost/v1/messages')))
            .toBe(registered ? m365 : undefined)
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
    }
  })
})

describe('account routing shared by several processes', () => {
  // Two managers over one profile stand in for two ghc-proxy processes, each
  // holding the routing table it loaded at startup.
  async function sharedProfile() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-shared-routing-'))
    const paths = {
      ACCOUNT_MANAGEMENT_JOURNAL_PATH: path.join(tempDir, 'account-management-transaction.json'),
      CONFIG_PATH: path.join(tempDir, 'config.json'),
      CONFIG_MIGRATION_BACKUP_PATH: path.join(tempDir, 'config.json.github-token-migration.bak'),
      CREDENTIALS_PATH: path.join(tempDir, 'credentials.json'),
    }
    await writeGitHubCredential('github-account1', undefined, paths, 'account1')
    await writeGitHubCredential('github-default', undefined, paths, 'default')
    const { routing } = initialState()
    await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({
      accountRouting: {
        baseHostname: routing.baseHostname,
        defaultAccount: routing.defaultAccount,
        hostnames: Object.fromEntries(routing.hostnames),
      },
    }))
    const readRouting = async () => (JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8')) as ConfigFile).accountRouting
    // Loads the routing saved at "startup", as runServer does.
    const process = async () => {
      const routing = compileAccountRouting((await readRouting())!, ['default', 'account1'])
      const runtimes = Array.from(routing.kinds, ([name, kind]) => kind === 'm365'
        ? createTargetRuntime(name, 'm365')
        : runtime(name, name))
      return new AccountManager({ routing, runtimes }, dependencies({
        persistence: createAccountManagerPersistence(paths),
      }))
    }
    return { paths, process, readRouting, tempDir }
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
    const { process, readRouting, tempDir } = await sharedProfile()
    const current = await process()
    const stale = await process()
    try {
      await current.registerM365Target({})
      await stale.setDefaultAccount('account1')

      expect(await readRouting()).toEqual({
        baseHostname: 'localhost',
        defaultAccount: 'account1',
        hostnames: {
          'default.localhost': 'default',
          'account1.localhost': 'account1',
          'm365.localhost': 'm365',
        },
      })
    }
    finally {
      await current.stop()
      await stale.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('removing a target elsewhere is not undone by a stale process', async () => {
    const { process, readRouting, tempDir } = await sharedProfile()
    const first = await process()
    try {
      await first.registerM365Target({})
    }
    finally {
      await first.stop()
    }
    // Both processes start after the registration; only one removes it.
    const current = await process()
    const stale = await process()
    try {
      await current.removeM365Target()
      await stale.setDefaultAccount('account1')

      expect((await readRouting())?.hostnames).toEqual({
        'default.localhost': 'default',
        'account1.localhost': 'account1',
      })
    }
    finally {
      await current.stop()
      await stale.stop()
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  test('reports a conflicting account addition instead of a generic failure', async () => {
    const { paths, process, tempDir } = await sharedProfile()
    const current = await process()
    const stale = await process()
    try {
      await current.registerM365Target({ hostname: 'shared.localhost' })
      const saved = await fs.readFile(paths.CONFIG_PATH, 'utf8')

      const session = await stale.beginAddAccount({ accountName: 'account2', hostname: 'shared.localhost' })
      expect(await stale.waitForAuthentication(session.id)).toMatchObject({
        state: 'failed',
        message: expect.stringContaining('changed by another ghc-proxy process'),
      })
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
    const { paths, process, readRouting, tempDir } = await sharedProfile()
    const current = await process()
    const stale = await process()
    try {
      await current.registerM365Target({})
      const saved = await fs.readFile(paths.CONFIG_PATH, 'utf8')

      await expect(stale.registerM365Target({ hostname: 'copilot.localhost' }))
        .rejects
        .toMatchObject({ status: 409 })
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
