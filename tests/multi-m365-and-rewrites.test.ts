import { Buffer } from 'node:buffer'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'bun:test'

import { AccountManager, createAccountManagerPersistence } from '~/accounts/manager'
import { setMsalBrokerLoader } from '~/clients/msc-auth'
import { compileAccountRouting } from '~/lib/account-routing'
import { readConfig } from '~/lib/config'
import { PATHS } from '~/lib/paths'
import { setProviderConfigForTests } from '~/lib/provider-config'
import { rewriteModel } from '~/pipeline/model-rewrite'
import { createDashboardRoutes } from '~/slices/dashboard/route'
import { createAccountRuntime, resetAccountRuntimes } from '~/state'
import { LOKI, SBT } from './helpers/m365'

const originalConfigPath = PATHS.CONFIG_PATH

afterEach(async () => {
  ;(PATHS as { CONFIG_PATH: string }).CONFIG_PATH = originalConfigPath
  setMsalBrokerLoader()
  setProviderConfigForTests()
  resetAccountRuntimes()
  await readConfig()
})

test('registers multiple M365 targets simultaneously with dedicated hostnames and endpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghc-multi-m365-'))
  try {
    const configPath = join(dir, 'config.json')
    const credentialsPath = join(dir, 'credentials.json')
    const journalPath = join(dir, 'account-management.journal.json')
    ;(PATHS as { CONFIG_PATH: string }).CONFIG_PATH = configPath

    setProviderConfigForTests({ m365: { defaultEndpoint: LOKI.endpoint, endpoints: [LOKI, SBT] } })
    setMsalBrokerLoader(async () => ({
      getAllAccounts: async () => [],
      acquireTokenSilent: async () => { throw new Error('offline test') },
      acquireTokenInteractive: async () => { throw new Error('offline test') },
    }))

    const backupPath = join(dir, 'config.migration.backup.json')
    writeFileSync(credentialsPath, JSON.stringify({
      version: 1,
      activeAccount: 'personal',
      accounts: {
        personal: { githubToken: Buffer.from('gh-token').toString('base64') },
      },
    }))
    writeFileSync(configPath, JSON.stringify({
      accountRouting: {
        baseHostname: 'localhost',
        defaultAccount: 'personal',
        hostnames: { 'personal.localhost': 'personal' },
      },
    }))
    await readConfig()

    const personal = createAccountRuntime('personal', { upstream: 'github', githubToken: 'gh-token' })
    const initialRouting = compileAccountRouting({
      baseHostname: 'localhost',
      defaultAccount: 'personal',
      hostnames: { 'personal.localhost': 'personal' },
    }, ['personal'])

    const manager = new AccountManager({
      knownAccountNames: ['personal'],
      routing: initialRouting,
      runtimes: [personal],
    }, {
      persistence: createAccountManagerPersistence({
        CONFIG_PATH: configPath,
        CONFIG_MIGRATION_BACKUP_PATH: backupPath,
        CREDENTIALS_PATH: credentialsPath,
        ACCOUNT_MANAGEMENT_JOURNAL_PATH: journalPath,
      }),
    })

    await manager.registerM365Target({
      target: 'm365-loki',
      hostname: 'm365-loki.localhost',
      endpoint: LOKI.endpoint,
      account: 'acc-1',
    })
    await manager.registerM365Target({
      target: 'm365-sbt',
      hostname: 'm365-sbt.localhost',
      endpoint: SBT.endpoint,
      account: 'acc-2',
    })

    const snapshot = manager.getAccountSnapshot()
    expect(snapshot.accounts.map(account => [account.name, account.hostname, account.runtime.auth.upstream, account.runtime.auth.m365Endpoint])).toEqual([
      ['m365-loki', 'm365-loki.localhost', 'm365', LOKI.endpoint],
      ['m365-sbt', 'm365-sbt.localhost', 'm365', SBT.endpoint],
      ['personal', 'personal.localhost', 'github', undefined],
    ])

    const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as {
      accountRouting: { hostnames: Record<string, string> }
      m365Targets: Record<string, { account?: string, endpoint?: string }>
    }
    expect(persisted.accountRouting.hostnames).toMatchObject({
      'personal.localhost': 'personal',
      'm365-loki.localhost': 'm365-loki',
      'm365-sbt.localhost': 'm365-sbt',
    })
    expect(persisted.m365Targets).toEqual({
      'm365-loki': { account: 'acc-1', endpoint: LOKI.endpoint },
      'm365-sbt': { account: 'acc-2', endpoint: SBT.endpoint },
    })

    // Reconfigure one target without affecting the other.
    await manager.configureM365Target({ target: 'm365-sbt', hostname: 'sbt-prod.localhost' })
    expect(manager.getAccountSnapshot().accounts.find(a => a.name === 'm365-sbt')?.hostname).toBe('sbt-prod.localhost')
    expect(manager.getAccountSnapshot().accounts.find(a => a.name === 'm365-loki')?.hostname).toBe('m365-loki.localhost')

    // Remove one M365 target via removeAccount; the other stays registered.
    await manager.removeAccount('m365-loki')
    expect(manager.getAccountSnapshot().accounts.map(a => a.name)).toEqual(['m365-sbt', 'personal'])

    await manager.stop()
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PUT /dashboard/api/behavior/model-rewrites persists rules and updates rewriteModel immediately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghc-model-rewrites-'))
  try {
    const configPath = join(dir, 'config.json')
    ;(PATHS as { CONFIG_PATH: string }).CONFIG_PATH = configPath
    writeFileSync(configPath, JSON.stringify({}))
    await readConfig()

    const app = createDashboardRoutes({ ui: null })
    const response = await app.handle(new Request('http://127.0.0.1:4141/dashboard/api/behavior/model-rewrites', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({
        modelRewrites: [
          { from: 'claude-opus-*', to: 'dev-exp-claude-opus-5.5' },
        ],
      }),
    }))

    expect(response.status).toBe(200)
    const body = await response.json() as { modelRewrites: Array<{ from: string, to: string }> }
    expect(body.modelRewrites).toEqual([{ from: 'claude-opus-*', to: 'dev-exp-claude-opus-5.5' }])
    expect(rewriteModel('claude-opus-4.6')).toMatchObject({
      originalModel: 'claude-opus-4.6',
      model: 'dev-exp-claude-opus-5.5',
      reason: 'CONFIG_REWRITE',
    })

    const saved = JSON.parse(readFileSync(configPath, 'utf8')) as { modelRewrites: Array<{ from: string, to: string }> }
    expect(saved.modelRewrites).toEqual([{ from: 'claude-opus-*', to: 'dev-exp-claude-opus-5.5' }])

    const invalid = await app.handle(new Request('http://127.0.0.1:4141/dashboard/api/behavior/model-rewrites', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({
        modelRewrites: [{ from: '   ', to: 'claude-opus-5.5' }],
      }),
    }))
    expect(invalid.status).toBe(400)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
