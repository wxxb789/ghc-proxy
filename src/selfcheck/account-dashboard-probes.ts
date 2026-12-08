import type { AccountRoutingConfig } from '~/lib/account-routing'
import type { RuntimeListener } from '~/lib/server-runtime'
import type { CopilotUsageResponse } from '~/types'

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { AccountManager } from '~/accounts/manager'
import { compileAccountRouting } from '~/lib/account-routing'
import {
  finalizeGitHubCredentialMigration,
  prepareGitHubCredential,
  readGitHubCredential,
  replaceGitHubCredentialDuringMigration,
  writeGitHubCredential,
} from '~/lib/credentials'
import { createRuntimeApp, listenRuntimeServer } from '~/lib/server-runtime'
import { DashboardQuotaCache } from '~/routes/dashboard/handler'
import { createDashboardRoutes } from '~/routes/dashboard/route'
import { createServer as createProxyServer } from '~/server'
import { DEFAULT_ACCOUNT_HOSTNAME, prepareLegacySingleAccountRoutingMigration } from '~/start'
import {
  configureAccountRuntimes,
  createAccountRuntime,
  resetAccountRuntimes,
  resolveRequestAccountRuntime,
} from '~/state'
import { assertProbe, firstNonLoopbackIpv4Address, requestAccountRoute, requestLocal } from './probe-utils'

const DASHBOARD_ASSET_REFERENCE_RE = /\s(?:src|href)="(\/dashboard\/[^"]+)"/g

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  }
  catch {
    return false
  }
}

export async function probeCredentialStoreMigrationContract(): Promise<void> {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ghc-proxy-selfcheck-credentials-'))
  const paths = {
    CONFIG_PATH: path.join(directory, 'config.json'),
    CREDENTIALS_PATH: path.join(directory, 'credentials.json'),
    CONFIG_MIGRATION_BACKUP_PATH: path.join(
      directory,
      'config.json.github-token-migration.bak',
    ),
  }
  const legacyConfig = JSON.stringify({
    githubToken: 'selfcheck-github-token',
    smallModel: 'selfcheck-small-model',
  })

  try {
    await fs.writeFile(paths.CONFIG_PATH, legacyConfig)
    const prepared = await prepareGitHubCredential(paths)
    assertProbe(prepared?.githubToken === 'selfcheck-github-token', 'legacy credential was not staged')
    assertProbe(prepared.migrationPending, 'legacy credential migration was not marked pending')
    assertProbe(
      await fs.readFile(paths.CONFIG_MIGRATION_BACKUP_PATH, 'utf8') === legacyConfig,
      'migration backup did not preserve the complete config',
    )

    const credentialsContent = await fs.readFile(paths.CREDENTIALS_PATH, 'utf8')
    assertProbe(
      !credentialsContent.includes('selfcheck-github-token'),
      'credentials.json persisted the raw GitHub token',
    )
    assertProbe(
      await finalizeGitHubCredentialMigration('selfcheck-github-token', paths),
      'pending credential migration was not finalized',
    )

    const config = JSON.parse(await fs.readFile(paths.CONFIG_PATH, 'utf8')) as Record<string, unknown>
    assertProbe(!('githubToken' in config), 'config.json retained the raw GitHub token')
    assertProbe(config.smallModel === 'selfcheck-small-model', 'config cleanup lost a non-credential field')
    assertProbe(!(await pathExists(paths.CONFIG_MIGRATION_BACKUP_PATH)), 'migration backup was not removed after finalization')

    const divergentConfig = JSON.stringify({
      githubToken: 'selfcheck-original-github-token',
      smallModel: 'selfcheck-small-model',
    })
    await fs.writeFile(paths.CONFIG_PATH, divergentConfig)

    const existingCredential = await fs.readFile(paths.CREDENTIALS_PATH, 'utf8')
    let initialMismatchRejected = false
    try {
      await prepareGitHubCredential(paths)
    }
    catch {
      initialMismatchRejected = true
    }
    assertProbe(initialMismatchRejected, 'first migration overwrote an existing active credential')
    assertProbe(
      await fs.readFile(paths.CREDENTIALS_PATH, 'utf8') === existingCredential,
      'rejected first migration changed the existing credential store',
    )
    assertProbe(
      await fs.readFile(paths.CONFIG_MIGRATION_BACKUP_PATH, 'utf8') === divergentConfig,
      'rejected first migration did not preserve the complete config backup',
    )

    await fs.rm(paths.CREDENTIALS_PATH)
    await fs.rm(paths.CONFIG_MIGRATION_BACKUP_PATH)
    const replacementConfig = JSON.stringify({
      githubToken: 'selfcheck-replacement-legacy-token',
      smallModel: 'selfcheck-small-model',
    })
    await fs.writeFile(paths.CONFIG_PATH, replacementConfig)
    await prepareGitHubCredential(paths)
    await replaceGitHubCredentialDuringMigration(
      'selfcheck-replacement-legacy-token',
      'selfcheck-replacement-token',
      'corp.ghe.com',
      paths,
    )
    const replacement = await readGitHubCredential(paths)
    assertProbe(
      replacement?.githubToken === 'selfcheck-replacement-token'
      && replacement.gheDomain === 'corp.ghe.com',
      'validated replacement credential was not committed',
    )
    const replacementCleanConfig = JSON.parse(
      await fs.readFile(paths.CONFIG_PATH, 'utf8'),
    ) as Record<string, unknown>
    assertProbe(
      !('githubToken' in replacementCleanConfig),
      'replacement migration retained the legacy config token',
    )

    await fs.rm(paths.CREDENTIALS_PATH)
    const interruptedReplacementConfig = JSON.stringify({
      githubToken: 'selfcheck-interrupted-legacy-token',
      smallModel: 'selfcheck-small-model',
    })
    await fs.writeFile(paths.CONFIG_PATH, interruptedReplacementConfig)
    await prepareGitHubCredential(paths)
    const interruptedReplacementToken = 'selfcheck-interrupted-replacement-token'
    await fs.writeFile(
      `${paths.CONFIG_MIGRATION_BACKUP_PATH}.replacement.json`,
      JSON.stringify({
        version: 1,
        legacyTokenDigest: createHash('sha256')
          .update('selfcheck-interrupted-legacy-token', 'utf8')
          .digest('hex'),
        replacementTokenDigest: createHash('sha256')
          .update(interruptedReplacementToken, 'utf8')
          .digest('hex'),
      }),
    )
    await writeGitHubCredential(interruptedReplacementToken, 'corp.ghe.com', paths)

    const resumedReplacement = await prepareGitHubCredential(paths)
    assertProbe(
      resumedReplacement?.githubToken === interruptedReplacementToken
      && resumedReplacement.migrationPending
      && resumedReplacement.replacementPending,
      'interrupted replacement migration did not resume with the validated replacement candidate',
    )
    assertProbe(
      await finalizeGitHubCredentialMigration(interruptedReplacementToken, paths),
      'interrupted replacement migration was not finalized after restart validation',
    )
    assertProbe(
      !(await pathExists(`${paths.CONFIG_MIGRATION_BACKUP_PATH}.replacement.json`)),
      'replacement migration journal survived successful finalization',
    )

    await fs.rm(paths.CREDENTIALS_PATH)
    const cleanedSplitConfig = JSON.stringify({
      githubToken: 'selfcheck-cleaned-split-legacy-token',
      smallModel: 'selfcheck-small-model',
    })
    await fs.writeFile(paths.CONFIG_PATH, cleanedSplitConfig)
    await prepareGitHubCredential(paths)
    await fs.writeFile(paths.CONFIG_PATH, JSON.stringify({
      smallModel: 'selfcheck-small-model',
    }))
    await replaceGitHubCredentialDuringMigration(
      'selfcheck-cleaned-split-legacy-token',
      'selfcheck-cleaned-split-replacement-token',
      undefined,
      paths,
    )
    assertProbe(
      (await readGitHubCredential(paths))?.githubToken
      === 'selfcheck-cleaned-split-replacement-token',
      'cleaned config split state rejected a validated replacement credential',
    )

    await fs.rm(paths.CREDENTIALS_PATH)
    await fs.writeFile(paths.CONFIG_PATH, divergentConfig)
    await prepareGitHubCredential(paths)
    await writeGitHubCredential('selfcheck-drifted-github-token', undefined, paths)

    const configBeforeRejection = await fs.readFile(paths.CONFIG_PATH, 'utf8')
    const credentialsBeforeRejection = await fs.readFile(paths.CREDENTIALS_PATH, 'utf8')
    const backupBeforeRejection = await fs.readFile(paths.CONFIG_MIGRATION_BACKUP_PATH, 'utf8')

    let prepareRejected = false
    try {
      await prepareGitHubCredential(paths)
    }
    catch {
      prepareRejected = true
    }
    assertProbe(prepareRejected, 'pending migration accepted a credential that drifted from its backup')

    let finalizeRejected = false
    try {
      await finalizeGitHubCredentialMigration('selfcheck-drifted-github-token', paths)
    }
    catch {
      finalizeRejected = true
    }
    assertProbe(finalizeRejected, 'migration finalization accepted a credential that drifted from its backup')

    assertProbe(
      await fs.readFile(paths.CONFIG_PATH, 'utf8') === configBeforeRejection,
      'rejected migration changed config.json',
    )
    assertProbe(
      await fs.readFile(paths.CREDENTIALS_PATH, 'utf8') === credentialsBeforeRejection,
      'rejected migration changed credentials.json',
    )
    assertProbe(
      await fs.readFile(paths.CONFIG_MIGRATION_BACKUP_PATH, 'utf8') === backupBeforeRejection,
      'rejected migration removed or changed the migration backup',
    )
  }
  finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

export async function probeDashboardBundleContract(): Promise<void> {
  const app = createDashboardRoutes()
  const [shellResponse, accountsResponse] = await Promise.all([
    app.handle(new Request('http://localhost/dashboard')),
    app.handle(new Request('http://localhost/dashboard/api/accounts')),
  ])

  assertProbe(shellResponse.status === 200, `dashboard shell returned ${shellResponse.status}; the UI was not embedded`)
  assertProbe(
    accountsResponse.status === 409,
    `dashboard account management availability returned ${accountsResponse.status}`,
  )
  const csp = shellResponse.headers.get('content-security-policy') ?? ''
  assertProbe(csp.includes('script-src \'self\'') && !csp.includes('unsafe-'), 'dashboard shell lost its strict CSP')

  const html = await shellResponse.text()
  const references = Array.from(html.matchAll(DASHBOARD_ASSET_REFERENCE_RE), match => match[1] ?? '')
  assertProbe(references.some(reference => reference.endsWith('.js')), 'dashboard shell lost its script reference')
  assertProbe(references.some(reference => reference.endsWith('.css')), 'dashboard shell lost its stylesheet reference')

  for (const reference of references) {
    const response = await app.handle(new Request(new URL(reference, 'http://localhost/dashboard').href))
    assertProbe(response.status === 200, `dashboard asset ${reference} returned ${response.status}`)
    const expectedType = reference.endsWith('.css') ? 'text/css' : 'text/javascript'
    assertProbe(
      response.headers.get('content-type')?.startsWith(expectedType) === true,
      `dashboard asset ${reference} has content type ${response.headers.get('content-type')}`,
    )
    assertProbe(response.headers.get('cache-control') === 'no-store', `dashboard asset ${reference} is cacheable`)
    assertProbe((await response.text()).length > 0, `dashboard asset ${reference} is empty`)
  }
}

export async function probeDashboardNodeListenerBoundary(): Promise<void> {
  const app = createRuntimeApp().use(createDashboardRoutes())
  let listener: RuntimeListener | undefined

  try {
    listener = await listenRuntimeServer(app, { hostname: '0.0.0.0', port: 0 })
    const port = listener.port

    const loopback = await requestLocal('127.0.0.1', port, `localhost:${port}`, '/dashboard')
    assertProbe(loopback.status === 200, `loopback dashboard request returned ${loopback.status}`)
    assertProbe(loopback.body.includes('/dashboard/assets/app.js'), 'loopback dashboard response lost its HTML')

    const remoteAddress = firstNonLoopbackIpv4Address()
    if (remoteAddress) {
      const remote = await requestLocal(remoteAddress, port, `localhost:${port}`, '/dashboard')
      assertProbe(remote.status === 403, `non-loopback dashboard request returned ${remote.status}`)
    }
  }
  finally {
    await listener?.close(true)
  }
}

export async function probeLegacySingleAccountRoutingMigration(): Promise<void> {
  const runtime = createAccountRuntime('default')
  runtime.auth.copilotToken = 'selfcheck-default-token'
  const migration = prepareLegacySingleAccountRoutingMigration('default', ['default'])
  const routingConfig: AccountRoutingConfig = {
    baseHostname: 'localhost',
    defaultAccount: 'default',
    hostnames: { [DEFAULT_ACCOUNT_HOSTNAME]: 'default' },
  }
  let persistedRouting: AccountRoutingConfig | undefined
  let listenerStarted = false
  const manager = new AccountManager({
    knownAccountNames: ['default'],
    routing: migration.routing,
    routingEnabled: false,
    runtimes: [runtime],
  }, {
    persistence: {
      addAccount: async () => {
        throw new Error('legacy migration must not add an account')
      },
      removeAccount: async () => {
        throw new Error('legacy migration must not remove an account')
      },
      persistRouting: async (routing, applyRuntime) => {
        assertProbe(!listenerStarted, 'legacy migration persisted routing after the listener started')
        persistedRouting = routing.next
        applyRuntime()
      },
    },
  })
  const app = createProxyServer({ logRequests: false })
  let listener: RuntimeListener | undefined

  try {
    let multiAccountMigrationRejected = false
    try {
      prepareLegacySingleAccountRoutingMigration('default', ['default', 'secondary'])
    }
    catch {
      multiAccountMigrationRejected = true
    }
    assertProbe(multiAccountMigrationRejected, 'legacy migration accepted multiple stored accounts')

    assertProbe(migration.accountName === 'default', 'legacy migration did not preserve the default account name')
    assertProbe(
      migration.routing.hostnames.get(DEFAULT_ACCOUNT_HOSTNAME) === 'default',
      'legacy migration did not configure default-account.localhost',
    )
    await manager.bootstrapAccountRouting(DEFAULT_ACCOUNT_HOSTNAME)

    assertProbe(
      JSON.stringify(persistedRouting) === JSON.stringify(routingConfig),
      'legacy migration did not persist default routing at default-account.localhost',
    )
    assertProbe(
      manager.getRoutingSummary().routingEnabled,
      'legacy migration did not enable named-account routing',
    )
    assertProbe(
      resolveRequestAccountRuntime(new Request(`http://${DEFAULT_ACCOUNT_HOSTNAME}/token`))?.name === 'default',
      'migrated default-account.localhost did not select the default account',
    )
    listenerStarted = true
    listener = await listenRuntimeServer(app, { hostname: '127.0.0.1', port: 0 })
    const port = listener.port
    const response = await requestAccountRoute(port, DEFAULT_ACCOUNT_HOSTNAME)
    assertProbe(response.status === 200, `migrated default hostname returned ${response.status}`)
    assertProbe(
      JSON.parse(response.body).token === 'selfcheck-default-token',
      'migrated default hostname selected the wrong account after listener startup',
    )
  }
  finally {
    await listener?.close(true)
    await manager.stop()
    resetAccountRuntimes()
  }
}

export async function probeDashboardNodeQuotaProjection(): Promise<void> {
  const runtime = createAccountRuntime('default')
  runtime.auth.githubToken = 'selfcheck-dashboard-github-token'
  const routing = compileAccountRouting({
    baseHostname: 'localhost',
    defaultAccount: 'default',
    hostnames: { 'default-account.localhost': 'default' },
  }, ['default'])
  const manager = new AccountManager({ routing, runtimes: [runtime] })
  let quotaLoads = 0
  const quotaCache = new DashboardQuotaCache(async () => {
    quotaLoads++
    return selfcheckUsageFixture()
  })
  const app = createRuntimeApp().use(createDashboardRoutes({ accountManager: manager, quotaCache }))
  let listener: RuntimeListener | undefined

  try {
    listener = await listenRuntimeServer(app, { hostname: '127.0.0.1', port: 0 })
    const port = listener.port

    const [overviewResponse, accountsResponse] = await Promise.all([
      requestLocal('127.0.0.1', port, `localhost:${port}`, '/dashboard/api/overview'),
      requestLocal('127.0.0.1', port, `localhost:${port}`, '/dashboard/api/accounts'),
    ])
    assertProbe(overviewResponse.status === 200, `Node dashboard overview returned ${overviewResponse.status}`)
    assertProbe(accountsResponse.status === 200, `Node dashboard accounts returned ${accountsResponse.status}`)
    assertProbe(quotaLoads === 1, `cold Dashboard quota projection loaded ${quotaLoads} time(s)`)

    const overview = JSON.parse(overviewResponse.body) as {
      quota?: { chat?: { remaining?: number }, status?: string }
    }
    const accounts = JSON.parse(accountsResponse.body) as {
      accounts?: Array<{ quota?: { chat?: { remaining?: number }, status?: string } }>
    }
    assertProbe(overview.quota?.status === 'ok', 'Node dashboard overview did not project cold-cache quota')
    assertProbe(overview.quota?.chat?.remaining === 80, 'Node dashboard overview projected the wrong quota')
    assertProbe(accounts.accounts?.length === 1, 'Node dashboard accounts did not project the default account')
    assertProbe(accounts.accounts[0]?.quota?.status === 'ok', 'Node dashboard accounts did not project cold-cache quota')
    assertProbe(accounts.accounts[0]?.quota?.chat?.remaining === 80, 'Node dashboard accounts projected the wrong quota')
  }
  finally {
    await listener?.close(true)
    await manager.stop()
    resetAccountRuntimes()
  }
}

export async function probeAccountHostnameRouting(): Promise<void> {
  const defaultRuntime = createAccountRuntime('default')
  defaultRuntime.auth.copilotToken = 'selfcheck-default-token'
  const account1Runtime = createAccountRuntime('account1')
  account1Runtime.auth.copilotToken = 'selfcheck-account1-token'
  configureAccountRuntimes(
    compileAccountRouting({
      baseHostname: 'localhost',
      defaultAccount: 'default',
      hostnames: {
        'default.localhost': 'default',
        'account1.localhost': 'account1',
      },
    }, ['default', 'account1']),
    [defaultRuntime, account1Runtime],
  )

  const app = createProxyServer({ logRequests: false })
  let listener: RuntimeListener | undefined
  try {
    listener = await listenRuntimeServer(app, { hostname: '127.0.0.1', port: 0 })
    const port = listener.port

    const defaultResponse = await requestAccountRoute(port, 'localhost')
    const loopbackResponse = await requestAccountRoute(port, '127.0.0.1')
    const account1Response = await requestAccountRoute(port, 'account1.localhost')
    const unknownResponse = await requestAccountRoute(port, 'unknown.localhost')
    const unknownRootResponse = await requestAccountRoute(port, 'unknown.localhost', '/')

    assertProbe(defaultResponse.status === 200, `default hostname returned ${defaultResponse.status}`)
    assertProbe(
      JSON.parse(defaultResponse.body).token === 'selfcheck-default-token',
      'default hostname selected the wrong account',
    )
    assertProbe(loopbackResponse.status === 200, `loopback hostname returned ${loopbackResponse.status}`)
    assertProbe(
      JSON.parse(loopbackResponse.body).token === 'selfcheck-default-token',
      'loopback hostname selected the wrong account',
    )
    assertProbe(account1Response.status === 200, `named hostname returned ${account1Response.status}`)
    assertProbe(
      JSON.parse(account1Response.body).token === 'selfcheck-account1-token',
      'named hostname selected the wrong account',
    )
    assertProbe(unknownResponse.status === 421, `unknown hostname returned ${unknownResponse.status}`)
    assertProbe(unknownRootResponse.status === 421, `unknown hostname root returned ${unknownRootResponse.status}`)
  }
  finally {
    await listener?.close(true)
    resetAccountRuntimes()
  }
}

function selfcheckUsageFixture(): CopilotUsageResponse {
  const quota = {
    entitlement: 100,
    overage_count: 0,
    overage_permitted: false,
    percent_remaining: 80,
    quota_id: 'selfcheck-quota-id',
    quota_remaining: 80,
    remaining: 80,
    unlimited: false,
  }
  return {
    access_type_sku: 'selfcheck-sku',
    analytics_tracking_id: 'selfcheck-analytics-id',
    assigned_date: '2026-01-01',
    can_signup_for_limited: false,
    chat_enabled: true,
    copilot_plan: 'individual',
    organization_login_list: [],
    organization_list: [],
    quota_reset_date: '2026-12-31',
    quota_snapshots: {
      chat: quota,
      completions: quota,
      premium_interactions: quota,
    },
  }
}
