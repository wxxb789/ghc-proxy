import type { AccountManagerDependencies, AccountManagerPersistence } from '~/accounts/manager'
import type { ConfigFile } from '~/lib/config'
import type { AccountRuntime } from '~/state'

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, mock } from 'bun:test'

import { compileAccountRouting } from '~/lib/account-routing'
import { getCachedConfig } from '~/lib/config'
import { writeGitHubCredential } from '~/lib/credentials'
import { createAccountRuntime, resetAccountRuntimes } from '~/state'

export const DEFAULT_DEVICE_AUTH = {
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  expiresAt: '2026-09-05T12:00:00.000Z',
  pollIntervalSeconds: 5,
} as const

export function buildAccountRuntime(name: string, login: string, token = `github-${name}`): AccountRuntime {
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

export function buildInitialAccountState() {
  const defaultRuntime = buildAccountRuntime('default', 'alice')
  const account1Runtime = buildAccountRuntime('account1', 'bob')
  const routing = compileAccountRouting({
    baseHostname: 'localhost',
    defaultAccount: 'default',
    hostnames: { 'default.localhost': 'default', 'account1.localhost': 'account1' },
  }, ['default', 'account1'])
  return { routing, runtimes: [defaultRuntime, account1Runtime] }
}

export function buildBootstrapAccountState(accountName = 'default') {
  const accountRuntime = buildAccountRuntime(accountName, 'alice')
  const routing = compileAccountRouting({
    baseHostname: 'localhost',
    defaultAccount: accountName,
    hostnames: { 'default-account.localhost': accountName },
  }, [accountName])
  return { routing, runtimes: [accountRuntime], routingEnabled: false }
}

export function buildAccountManagerDeps(overrides: Partial<AccountManagerDependencies> = {}): AccountManagerDependencies {
  const persistence: AccountManagerPersistence = {
    addAccount: async (_input, applyRuntime) => applyRuntime(),
    removeAccount: async (_accountName, _routing, applyRuntime) => applyRuntime(),
    persistRouting: async (_routing, applyRuntime) => applyRuntime(),
  }
  return {
    beginAuthentication: async ({ accountName }) => ({
      authorization: DEFAULT_DEVICE_AUTH,
      completion: Promise.resolve({
        githubToken: `github-${accountName}`,
        runtime: buildAccountRuntime(accountName, 'carol'),
        stopRefresh: mock(() => {}),
      }),
    }),
    createSessionId: () => 'session-1',
    persistence,
    ...overrides,
  }
}

export function buildAccountProfilePaths(tempDir: string) {
  return {
    ACCOUNT_MANAGEMENT_JOURNAL_PATH: path.join(tempDir, 'account-management-transaction.json'),
    APP_DIR: tempDir,
    CONFIG_PATH: path.join(tempDir, 'config.json'),
    CONFIG_MIGRATION_BACKUP_PATH: path.join(tempDir, 'config.json.github-token-migration.bak'),
    CREDENTIALS_PATH: path.join(tempDir, 'credentials.json'),
  }
}

export async function createPersistedAccountFixture(
  prefix: string,
  extraConfig: Record<string, unknown> = {},
) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const paths = buildAccountProfilePaths(tempDir)
  const state = buildInitialAccountState()
  await writeGitHubCredential('github-account1', undefined, paths, 'account1')
  await writeGitHubCredential('github-default', undefined, paths, 'default')
  await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({
    ...extraConfig,
    accountRouting: {
      baseHostname: state.routing.baseHostname,
      defaultAccount: state.routing.defaultAccount,
      hostnames: Object.fromEntries(state.routing.hostnames),
    },
  }))
  return { paths, state, tempDir }
}

export function useAccountRuntimeReset(): void {
  beforeEach(() => resetAccountRuntimes())
  afterEach(() => resetAccountRuntimes())
}

export function useCachedConfigIsolation(): void {
  let savedConfig: ConfigFile

  beforeEach(() => {
    savedConfig = structuredClone(getCachedConfig())
  })

  afterEach(() => {
    const config = getCachedConfig()
    for (const key of Object.keys(config))
      Reflect.deleteProperty(config, key)
    Object.assign(config, savedConfig)
  })
}
