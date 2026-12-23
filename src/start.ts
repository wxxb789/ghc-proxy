#!/usr/bin/env node

import type { CompiledAccountRouting } from '~/lib/account-routing'
import type { AuthStore } from '~/state/auth'
import process from 'node:process'

import { defineCommand } from 'citty'
import consola from 'consola'

import { AccountManager } from '~/accounts/manager'
import { createTargetRuntime, initializeM365Target } from '~/accounts/target-runtime'
import { initProxyFromEnv } from '~/cli/proxy'
import { generateEnvScript } from '~/cli/shell'
import { printStartupBanner } from '~/cli/startup-banner'
import { cacheModels, cacheVSCodeVersion } from '~/clients/factory'
import { applyGheDomain } from '~/clients/ghe-domain'
import { recoverAccountManagementTransaction } from '~/lib/account-management-transaction'
import { compileAccountRouting, M365_DEFAULT_HOSTNAME, normalizeAccountName, RESERVED_M365_TARGET } from '~/lib/account-routing'
import {
  getCachedConfig,
  MAX_UPSTREAM_QUEUE_RETRIES,
  MAX_UPSTREAM_RECOVERY_BUDGET_SECONDS,
  MIN_UPSTREAM_RECOVERY_BUDGET_SECONDS,
  readConfig,
} from '~/lib/config'
import { inspectGitHubCredential, readGitHubCredentials } from '~/lib/credentials'
import { ensurePaths } from '~/lib/paths'
import { isLoopbackHostname } from '~/lib/peer'
import { loadProviderConfig } from '~/lib/provider-config'
import { listenRuntimeServer } from '~/lib/server-runtime'
import { setupAuthTokens, setupRuntimeOverrideTokens } from '~/lib/token'
import { createServer } from '~/server'
import {
  aliasLegacyAccountRuntime,
  authStore,
  configureAccountRuntimes,
  modelCache,
  resetAccountRuntimes,
  runtimeStore,
  runWithAccountRuntime,
} from '~/state'
import { getTargetAvailability, isM365OnlyRouting } from '~/state/account-runtime'
import { configureUpstreamRequestQueue } from '~/targets'

interface RunServerOptions {
  port: number
  /** Bind address for the listener; defaults to loopback. */
  host?: string
  verbose: boolean
  accountType: string
  manual: boolean
  rateLimit?: number
  rateLimitWait: boolean
  githubToken?: string
  /** `github` (default) or `m365`; the latter needs no GitHub credentials. */
  upstream?: string
  providerConfigPath?: string
  /** Broker home account id or exact email for the `m365` upstream. */
  mscAuthAccount?: string
  claudeCode: boolean
  showToken: boolean
  proxyEnv: boolean
  idleTimeoutSeconds?: number
  upstreamTimeoutSeconds?: number
  upstreamQueueConcurrency?: number
  upstreamQueueMaxRetries?: number
  upstreamRecoveryBudgetSeconds?: number
  upstreamQueueBaseDelaySeconds?: number
  upstreamQueueMaxDelaySeconds?: number
  gheDomain?: string
  dumpFailedPayloads: boolean
}

const UNSIGNED_INTEGER_RE = /^\d+$/
export const DEFAULT_ACCOUNT_HOSTNAME = 'default-account.localhost'

export interface LegacySingleAccountRoutingMigration {
  accountName: string
  routing: CompiledAccountRouting
}

export function prepareLegacySingleAccountRoutingMigration(
  activeAccount: string,
  accountNames: readonly string[],
): LegacySingleAccountRoutingMigration {
  if (accountNames.length !== 1) {
    throw new Error('Legacy Dashboard migration requires exactly one stored GitHub account.')
  }

  const accountName = normalizeAccountName(activeAccount)
  return {
    accountName,
    routing: compileAccountRouting({
      baseHostname: 'localhost',
      defaultAccount: accountName,
      hostnames: { [DEFAULT_ACCOUNT_HOSTNAME]: accountName },
    }, accountNames),
  }
}

async function maybeCopyClaudeCodeCommand(serverUrl: string): Promise<void> {
  const models = modelCache.getModels()
  if (!models) {
    return
  }

  const selectableModels = models.data.filter(
    model => model.model_picker_enabled,
  )
  const modelOptions
    = selectableModels.length > 0 ? selectableModels : models.data

  const selectedModel = await consola.prompt(
    'Select a model to use with Claude Code',
    {
      type: 'select',
      options: modelOptions.map(model => model.id),
    },
  )

  const selectedSmallModel = await consola.prompt(
    'Select a small model to use with Claude Code',
    {
      type: 'select',
      options: modelOptions.map(model => model.id),
    },
  )

  const command = generateEnvScript(
    {
      ANTHROPIC_BASE_URL: serverUrl,
      ANTHROPIC_AUTH_TOKEN: 'dummy',
      ANTHROPIC_MODEL: selectedModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: selectedModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: selectedSmallModel,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
    'claude',
  )

  consola.info(`Claude Code command:\n${command}`)
}

async function runServer(options: RunServerOptions): Promise<void> {
  const accountType: 'individual' | 'business' | 'enterprise'
    = (
      options.accountType === 'individual'
      || options.accountType === 'business'
      || options.accountType === 'enterprise'
    )
      ? options.accountType
      : 'individual'

  if (accountType !== options.accountType) {
    consola.warn(
      `Unknown account type "${options.accountType}". Falling back to "individual".`,
    )
  }

  if (options.proxyEnv) {
    await initProxyFromEnv()
  }

  if (options.verbose) {
    consola.level = 5
    consola.info('Verbose logging enabled')
  }

  if (accountType !== 'individual') {
    consola.debug(`Using ${accountType} plan GitHub account`)
  }
  runtimeStore.dumpFailedPayloads = resolveDumpFailedPayloadsOption(options.dumpFailedPayloads)

  await ensurePaths()
  resetAccountRuntimes()
  await recoverAccountManagementTransaction()
  await readConfig()
  loadProviderConfig(options.providerConfigPath)
  const cachedConfig = getCachedConfig()

  const upstream = options.upstream === 'm365' ? 'm365' : 'github'
  authStore.upstream = upstream
  if (upstream === 'm365') {
    consola.debug('Upstream: Microsoft 365 Copilot gateway')
  }

  const upstreamQueueConcurrency = options.upstreamQueueConcurrency ?? cachedConfig.upstreamQueueConcurrency
  const upstreamQueueMaxRetries = options.upstreamQueueMaxRetries ?? cachedConfig.upstreamQueueMaxRetries
  const upstreamRecoveryBudgetSeconds = options.upstreamRecoveryBudgetSeconds ?? cachedConfig.upstreamRecoveryBudgetSeconds
  const upstreamQueueBaseDelaySeconds = options.upstreamQueueBaseDelaySeconds ?? cachedConfig.upstreamQueueBaseDelaySeconds
  const upstreamQueueMaxDelaySeconds = options.upstreamQueueMaxDelaySeconds ?? cachedConfig.upstreamQueueMaxDelaySeconds

  configureUpstreamRequestQueue({
    concurrency: upstreamQueueConcurrency,
    maxRetries: upstreamQueueMaxRetries,
    recoveryBudgetMs: secondsToMs(upstreamRecoveryBudgetSeconds),
    baseDelayMs: secondsToMs(upstreamQueueBaseDelaySeconds),
    maxDelayMs: secondsToMs(upstreamQueueMaxDelaySeconds),
  })

  let accountSetup: {
    accountManager?: AccountManager
    cleanup: () => void | Promise<void>
  }
  if (upstream === 'm365') {
    // M365 only: one target, no GitHub credentials, loopback-only listener.
    const target = createTargetRuntime(RESERVED_M365_TARGET, 'm365', {
      mscAuthAccount: options.mscAuthAccount ?? cachedConfig.m365?.account,
      auth: serverAuthDefaults(options, accountType),
    })
    await initializeM365Target(target)
    const availability = getTargetAvailability(target)
    if (availability?.status === 'ready') {
      consola.debug(`M365 target ready (account ${target.auth.mscAuthAccount ?? 'default'})`)
    }
    else {
      consola.warn(`M365 target unavailable: ${availability?.cause ?? 'unknown cause'}`)
    }
    configureAccountRuntimes(
      compileAccountRouting({
        baseHostname: 'localhost',
        defaultAccount: RESERVED_M365_TARGET,
        hostnames: { [M365_DEFAULT_HOSTNAME]: RESERVED_M365_TARGET },
      }, []),
      [target],
    )
    accountSetup = {
      accountManager: undefined,
      cleanup: () => {},
    }
  }
  else if (cachedConfig.accountRouting) {
    accountSetup = await setupRoutedAccounts(
      options,
      accountType,
      cachedConfig.accountRouting,
    )
  }
  else if (!options.githubToken && options.gheDomain === undefined) {
    accountSetup = await setupLegacyAccountManager(
      options,
      accountType,
      cachedConfig.gheDomain,
    )
  }
  else {
    consola.warn(
      'Dashboard named-account migration is unavailable while a process-wide GitHub token or GHE tenant override is active.',
    )
    accountSetup = {
      accountManager: undefined,
      cleanup: await setupLegacyAccount(options, accountType, cachedConfig.gheDomain),
    }
  }

  const loopbackOnly = isM365OnlyRouting()
  const bindHostname = resolveBindHostname(options.host, loopbackOnly)
  if (loopbackOnly && options.host && !isLoopbackHostname(options.host.trim())) {
    consola.warn(
      `Ignoring --host ${JSON.stringify(options.host)}: an M365-only target listens on 127.0.0.1 because its credential is bound to this machine.`,
    )
  }
  const serverHostname = loopbackOnly
    ? '127.0.0.1'
    : accountSetup.accountManager?.getRoutingSummary().baseHostname ?? bindHostname
  const serverUrl = `http://${serverHostname}:${options.port}`

  try {
    if (options.claudeCode) {
      if (!modelCache.getModels()) {
        if (isM365OnlyRouting() || cachedConfig.accountRouting !== undefined) {
          consola.warn('Skipping the Claude Code command: the default target has no models yet.')
        }
        else {
          throw new Error('Models should be loaded by now')
        }
      }
      if (modelCache.getModels())
        await maybeCopyClaudeCodeCommand(serverUrl)
    }

    const app = createServer({
      accountManager: accountSetup.accountManager,
      idleTimeout: options.idleTimeoutSeconds,
      serverPort: options.port,
    })
    // Loopback is the default because every credential this proxy holds is
    // usable without further auth; LAN exposure is a deliberate `--host` opt-in.
    // An M365-only target can never opt in: its credential is the user's own
    // Microsoft account.
    const listener = await listenRuntimeServer(app, {
      port: options.port,
      hostname: bindHostname,
    })
    printStartupBanner(`http://${serverHostname}:${listener.port}`)

    const shutdown = async () => {
      consola.info('Shutting down gracefully...')
      await listener.close()
      await accountSetup.cleanup()
      process.exit(0)
    }

    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
  }
  catch (error) {
    try {
      await accountSetup.cleanup()
    }
    catch {
      consola.error('Failed to clean up account resources after startup failure.')
    }
    resetAccountRuntimes()
    throw error
  }
}

function applyServerAuthOptions(
  target: AuthStore,
  options: RunServerOptions,
  accountType: AuthStore['accountType'],
): void {
  target.accountType = accountType
  target.manualApprove = options.manual
  target.rateLimitSeconds = options.rateLimit
  target.rateLimitWait = options.rateLimitWait
  target.showToken = options.showToken
  target.upstreamTimeoutSeconds = options.upstreamTimeoutSeconds
}

async function setupLegacyAccount(
  options: RunServerOptions,
  accountType: AuthStore['accountType'],
  persistedGheDomain?: string,
): Promise<() => void> {
  applyServerAuthOptions(authStore, options, accountType)

  if (options.githubToken) {
    authStore.githubToken = options.githubToken
    consola.debug('Using provided GitHub token')
  }

  applyGheDomain(authStore, persistedGheDomain, options.gheDomain)
  await cacheVSCodeVersion()

  const cleanup = options.githubToken
    ? await setupRuntimeOverrideTokens()
    : await setupAuthTokens({
        explicitGheDomain: options.gheDomain === undefined
          ? undefined
          : { value: authStore.gheDomain },
      })

  try {
    await cacheModels()
    return cleanup
  }
  catch (error) {
    cleanup()
    throw error
  }
}

async function setupLegacyAccountManager(
  options: RunServerOptions,
  accountType: AuthStore['accountType'],
  persistedGheDomain?: string,
): Promise<{
  accountManager?: AccountManager
  cleanup: () => void | Promise<void>
}> {
  const storedCredentials = await readGitHubCredentials()
  const activeGheDomain = storedCredentials
    ? storedCredentials.accounts[storedCredentials.activeAccount]!.gheDomain
    : persistedGheDomain
  let initialMigration: LegacySingleAccountRoutingMigration
  try {
    initialMigration = prepareLegacySingleAccountRoutingMigration(
      storedCredentials?.activeAccount ?? 'default',
      storedCredentials ? Object.keys(storedCredentials.accounts) : ['default'],
    )
  }
  catch {
    consola.warn(
      storedCredentials && Object.keys(storedCredentials.accounts).length !== 1
        ? 'Dashboard named-account migration is unavailable because credentials.json contains multiple accounts without accountRouting. Configure accountRouting explicitly before enabling hostname routing.'
        : 'Dashboard named-account migration is unavailable because the active legacy account name is not routing-compatible.',
    )
    return {
      accountManager: undefined,
      cleanup: await setupLegacyAccount(options, accountType, activeGheDomain),
    }
  }
  const { accountName } = initialMigration
  const runtime = aliasLegacyAccountRuntime(accountName)
  let cleanup: (() => void) | undefined
  try {
    cleanup = await runWithAccountRuntime(
      runtime,
      () => setupLegacyAccount(options, accountType, activeGheDomain),
    )
    const credentials = await readGitHubCredentials()
    if (!credentials) {
      throw new Error('Legacy account migration requires a persisted GitHub credential.')
    }
    const migration = prepareLegacySingleAccountRoutingMigration(
      credentials.activeAccount,
      Object.keys(credentials.accounts),
    )
    if (migration.accountName !== accountName) {
      throw new Error('The active legacy account changed while Dashboard migration was being prepared.')
    }

    const accountManager = new AccountManager({
      authDefaults: serverAuthDefaults(options, accountType),
      knownAccountNames: credentials ? Object.keys(credentials.accounts) : [],
      refreshCleanups: new Map([[accountName, cleanup]]),
      routing: migration.routing,
      routingEnabled: false,
      runtimes: [runtime],
    })
    await accountManager.bootstrapAccountRouting(DEFAULT_ACCOUNT_HOSTNAME)
    consola.debug(
      `Migrated legacy account ${JSON.stringify(accountName)} to named-account routing at ${DEFAULT_ACCOUNT_HOSTNAME}.`,
    )
    return {
      accountManager,
      cleanup: () => accountManager.stop(),
    }
  }
  catch (error) {
    cleanup?.()
    resetAccountRuntimes()
    throw error
  }
}

async function setupRoutedAccounts(
  options: RunServerOptions,
  accountType: AuthStore['accountType'],
  routingConfig: NonNullable<ReturnType<typeof getCachedConfig>['accountRouting']>,
): Promise<{ accountManager: AccountManager, cleanup: () => void }> {
  if (options.githubToken) {
    throw new Error('--github-token cannot be used with accountRouting because it is not bound to a named account.')
  }
  if (options.gheDomain !== undefined) {
    throw new Error('--ghe-domain cannot be used with accountRouting; configure the tenant on each named credential.')
  }

  const migrationStatus = await inspectGitHubCredential()
  if (migrationStatus.migrationPending) {
    applyServerAuthOptions(authStore, options, accountType)
    applyGheDomain(authStore, getCachedConfig().gheDomain)
    const cleanupMigration = await setupAuthTokens()
    cleanupMigration()
  }

  const credentials = await readGitHubCredentials()
  const m365TargetsConfig = getCachedConfig().m365Targets ?? {}
  const compiled = compileAccountRouting(
    routingConfig,
    credentials ? Object.keys(credentials.accounts) : [],
    Object.keys(m365TargetsConfig),
  )
  const targetNames = Array.from(compiled.kinds.keys())
  const githubTargets = targetNames.filter(name => compiled.kinds.get(name) === 'github')
  if (githubTargets.length > 0 && !credentials) {
    throw new Error('accountRouting requires credentials.json with every referenced named account.')
  }

  const runtimes = targetNames.map((accountName) => {
    if (compiled.kinds.get(accountName) === 'm365') {
      const targetConfig = accountName === RESERVED_M365_TARGET
        ? getCachedConfig().m365
        : m365TargetsConfig[accountName]
      return createTargetRuntime(accountName, 'm365', {
        m365Endpoint: targetConfig?.endpoint,
        mscAuthAccount: options.mscAuthAccount ?? targetConfig?.account,
        auth: serverAuthDefaults(options, accountType),
      })
    }
    const credential = credentials!.accounts[accountName]!
    const runtime = createTargetRuntime(accountName, 'github')
    applyServerAuthOptions(runtime.auth, options, accountType)
    applyGheDomain(runtime.auth, credential.gheDomain)
    return runtime
  })

  const cleanups = new Map<string, () => void>()
  try {
    for (const runtime of runtimes) {
      if (compiled.kinds.get(runtime.name) === 'm365') {
        await initializeM365Target(runtime)
        const availability = getTargetAvailability(runtime)
        if (availability?.status === 'ready') {
          consola.debug(`M365 target ${JSON.stringify(runtime.name)} ready`)
        }
        else {
          consola.warn(
            `M365 target ${JSON.stringify(runtime.name)} unavailable: ${availability?.cause ?? 'unknown cause'}`,
          )
        }
        continue
      }
      consola.debug(`Initializing GitHub account ${JSON.stringify(runtime.name)}`)
      const cleanup = await runWithAccountRuntime(runtime, async () => {
        await cacheVSCodeVersion()
        const stopRefresh = await setupAuthTokens({ accountName: runtime.name })
        try {
          await cacheModels(runtime.target)
          return stopRefresh
        }
        catch (error) {
          stopRefresh()
          throw error
        }
      })
      cleanups.set(runtime.name, cleanup)
    }
  }
  catch (error) {
    for (const cleanup of Array.from(cleanups.values()).reverse()) {
      cleanup()
    }
    resetAccountRuntimes()
    throw error
  }

  try {
    const accountManager = new AccountManager({
      authDefaults: serverAuthDefaults(options, accountType),
      knownAccountNames: credentials ? Object.keys(credentials.accounts) : [],
      refreshCleanups: cleanups,
      routing: compiled,
      runtimes,
    })
    return {
      accountManager,
      cleanup: () => accountManager.stop(),
    }
  }
  catch (error) {
    for (const cleanup of Array.from(cleanups.values()).reverse()) {
      cleanup()
    }
    resetAccountRuntimes()
    throw error
  }
}

function serverAuthDefaults(
  options: RunServerOptions,
  accountType: AuthStore['accountType'],
): Partial<AuthStore> {
  return {
    accountType,
    manualApprove: options.manual,
    rateLimitSeconds: options.rateLimit,
    rateLimitWait: options.rateLimitWait,
    showToken: false,
    mscAuthAccount: options.mscAuthAccount,
    upstreamTimeoutSeconds: options.upstreamTimeoutSeconds,
  }
}

export function parseIntArg(
  raw: string | undefined,
  name: string,
  fallbackMsg: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (raw === undefined)
    return undefined
  const normalized = raw.trim()
  const n = Number(normalized)
  if (!UNSIGNED_INTEGER_RE.test(normalized) || !Number.isSafeInteger(n) || n < min || n > max) {
    consola.warn(`Invalid --${name} value "${raw}". ${fallbackMsg}`)
    return undefined
  }
  return n
}

/**
 * The listener address for this run. Loopback is the default: the proxy's
 * routes authenticate with the stored Copilot/M365 credential, so binding all
 * interfaces would hand every LAN peer the same authority as the local user.
 * An M365-only process cannot leave loopback at all.
 */
export function resolveBindHostname(host: string | undefined, loopbackOnly: boolean): string {
  if (loopbackOnly)
    return '127.0.0.1'
  const trimmed = host?.trim()
  return trimmed || '127.0.0.1'
}

function secondsToMs(seconds: number | undefined): number | undefined {
  return seconds === undefined ? undefined : seconds * 1000
}

export function resolveDumpFailedPayloadsOption(
  cliEnabled: boolean,
  envValue = process.env.DUMP_FAILED_PAYLOADS,
): boolean {
  if (cliEnabled) {
    return true
  }

  return envValue === '1' || envValue?.toLowerCase() === 'true'
}

export const start = defineCommand({
  meta: {
    name: 'start',
    description: 'Start the Copilot API server',
  },
  args: {
    'port': {
      alias: 'p',
      type: 'string',
      default: '4141',
      description: 'Port to listen on',
    },
    'host': {
      type: 'string',
      default: '127.0.0.1',
      description: 'Address to bind (default: 127.0.0.1; use 0.0.0.0 to expose the LAN)',
    },
    'verbose': {
      alias: 'v',
      type: 'boolean',
      default: false,
      description: 'Enable verbose logging',
    },
    'account-type': {
      alias: 'a',
      type: 'string',
      default: 'individual',
      description: 'Account type to use (individual, business, enterprise)',
    },
    'manual': {
      type: 'boolean',
      default: false,
      description: 'Enable manual request approval',
    },
    'rate-limit': {
      alias: 'r',
      type: 'string',
      description: 'Rate limit in seconds between requests',
    },
    'wait': {
      alias: 'w',
      type: 'boolean',
      default: false,
      description:
        'Wait instead of error when rate limit is hit. Has no effect if rate limit is not set',
    },
    'github-token': {
      alias: 'g',
      type: 'string',
      description:
        'Provide GitHub token directly (must be generated using the `auth` subcommand)',
    },
    'upstream': {
      type: 'string',
      default: 'github',
      description:
        'Upstream API: github (default) or m365 (Microsoft 365 Copilot gateway, Windows only)',
    },
    'provider-config': {
      type: 'string',
      description: 'Path to provider-config.json (overrides GHC_PROVIDER_CONFIG)',
    },
    'msc-auth-account': {
      type: 'string',
      description:
        'Windows broker home account ID or exact email for the M365 upstream',
    },
    'claude-code': {
      alias: 'c',
      type: 'boolean',
      default: false,
      description:
        'Generate a command to launch Claude Code with Copilot API config',
    },
    'show-token': {
      type: 'boolean',
      default: false,
      description: 'Show GitHub and Copilot tokens on fetch and refresh',
    },
    'proxy-env': {
      type: 'boolean',
      default: false,
      description: 'Initialize proxy from environment variables',
    },
    'idle-timeout': {
      type: 'string',
      default: '120',
      description: 'Bun server idle timeout in seconds',
    },
    'upstream-timeout': {
      type: 'string',
      default: '1800',
      description: 'Upstream request timeout in seconds (0 to disable). Enforced as a total-duration limit; both runtimes additionally apply their own ~300s idle timeout to fetch, which a steadily streaming response does not trip.',
    },
    'upstream-queue-concurrency': {
      type: 'string',
      description: 'Maximum concurrent Copilot upstream requests per endpoint (default: 32)',
    },
    'upstream-queue-retries': {
      type: 'string',
      description: 'Maximum retries for transient upstream responses (0-2, default: 1)',
    },
    'upstream-recovery-budget': {
      type: 'string',
      description: 'Recovery budget in seconds after the first retryable outcome (1-120, default: 60)',
    },
    'upstream-queue-base-delay': {
      type: 'string',
      description: 'Base delay in seconds for upstream retry backoff when Retry-After is absent (default: 2)',
    },
    'upstream-queue-max-delay': {
      type: 'string',
      description: 'Maximum delay in seconds for upstream retry backoff (default: 60)',
    },
    'ghe-domain': {
      alias: 'ghe',
      type: 'string',
      description: 'Company GHE domain for GitHub Enterprise Cloud (e.g. company.ghe.com)',
    },
    'dump-failed-payloads': {
      alias: 'D',
      type: 'boolean',
      default: false,
      description: 'Dump failed /responses payloads on upstream 400 errors',
    },
  },
  run({ args }) {
    const port = parseIntArg(args.port, 'port', 'Server not started.', 1, 65_535)
    if (port === undefined)
      throw new Error(`Invalid --port value "${args.port}".`)
    const rateLimit = parseIntArg(args['rate-limit'], 'rate-limit', 'Rate limiting disabled.')
    const idleTimeoutSeconds = parseIntArg(args['idle-timeout'], 'idle-timeout', 'Falling back to Bun default.')
    const upstreamTimeoutSeconds = parseIntArg(args['upstream-timeout'], 'upstream-timeout', 'Falling back to default (1800s).')
    const upstreamQueueConcurrency = parseIntArg(args['upstream-queue-concurrency'], 'upstream-queue-concurrency', 'Using default upstream queue concurrency.', 1)
    const upstreamQueueMaxRetries = parseIntArg(args['upstream-queue-retries'], 'upstream-queue-retries', 'Using default upstream queue retry count.', 0, MAX_UPSTREAM_QUEUE_RETRIES)
    const upstreamRecoveryBudgetSeconds = parseIntArg(args['upstream-recovery-budget'], 'upstream-recovery-budget', 'Using default upstream recovery budget.', MIN_UPSTREAM_RECOVERY_BUDGET_SECONDS, MAX_UPSTREAM_RECOVERY_BUDGET_SECONDS)
    const upstreamQueueBaseDelaySeconds = parseIntArg(args['upstream-queue-base-delay'], 'upstream-queue-base-delay', 'Using default upstream queue base delay.')
    const upstreamQueueMaxDelaySeconds = parseIntArg(args['upstream-queue-max-delay'], 'upstream-queue-max-delay', 'Using default upstream queue max delay.')

    return runServer({
      port,
      host: args.host,
      verbose: args.verbose,
      accountType: args['account-type'],
      manual: args.manual,
      rateLimit,
      rateLimitWait: args.wait,
      githubToken: args['github-token'],
      upstream: args.upstream,
      providerConfigPath: args['provider-config'],
      mscAuthAccount: args['msc-auth-account'],
      claudeCode: args['claude-code'],
      showToken: args['show-token'],
      proxyEnv: args['proxy-env'],
      idleTimeoutSeconds,
      upstreamTimeoutSeconds,
      upstreamQueueConcurrency,
      upstreamQueueMaxRetries,
      upstreamRecoveryBudgetSeconds,
      upstreamQueueBaseDelaySeconds,
      upstreamQueueMaxDelaySeconds,
      gheDomain: args['ghe-domain'],
      dumpFailedPayloads: args['dump-failed-payloads'],
    })
  },
})
