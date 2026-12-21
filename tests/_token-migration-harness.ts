import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterAll, afterEach, beforeEach, mock, spyOn } from 'bun:test'

export async function createTokenMigrationHarness() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-test-token-'))
  const testPaths = {
    ACCOUNT_MANAGEMENT_JOURNAL_PATH: path.join(tempDir, 'account-management-transaction.json'),
    APP_DIR: tempDir,
    CONFIG_PATH: path.join(tempDir, 'config.json'),
    CREDENTIALS_PATH: path.join(tempDir, 'credentials.json'),
    CONFIG_MIGRATION_BACKUP_PATH: path.join(tempDir, 'config.json.github-token-migration.bak'),
  }

  const logs = {
    info: mock(() => {}),
    debug: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
    success: mock(() => {}),
    box: mock(() => {}),
  }
  await mock.module('consola', () => ({ default: { level: 0, ...logs } }))

  const listenCalls: Array<number> = []
  const serverOptions: unknown[] = []
  const state = {
    listenFailure: undefined as unknown,
    githubUserFailure: undefined as unknown,
    copilotTokenFailure: undefined as unknown,
    githubUserFailuresByToken: new Map<string, unknown>(),
    copilotTokenFailuresByToken: new Map<string, unknown>(),
    githubUserTokens: [] as Array<string | undefined>,
    githubUserApiBaseUrls: [] as Array<string | undefined>,
    copilotTokenTokens: [] as Array<string | undefined>,
    copilotUsageTokens: [] as Array<string | undefined>,
    copilotUsageApiBaseUrls: [] as Array<string | undefined>,
  }

  await mock.module('../src/server', () => ({
    createServer: (options?: unknown) => {
      serverOptions.push(options)
      return {}
    },
  }))

  await mock.module('../src/lib/server-runtime', () => ({
    listenRuntimeServer: async (_app: unknown, options: { port: number }) => {
      if (state.listenFailure)
        throw state.listenFailure
      listenCalls.push(options.port)
      return { port: options.port, url: new URL(`http://localhost:${options.port}`), close: async () => {} }
    },
  }))

  const mockPollAccessToken = mock(() => Promise.resolve('new-test-token'))
  const mockGetGitHubUser = mock(() =>
    state.githubUserFailure ? Promise.reject(state.githubUserFailure) : Promise.resolve({ login: 'test-user' }),
  )
  const mockGetCopilotToken = mock(() =>
    state.copilotTokenFailure
      ? Promise.reject(state.copilotTokenFailure)
      : Promise.resolve({ token: 'copilot-token', expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_in: 1800 }),
  )

  await mock.module('../src/clients/vscode-client', () => ({
    getVSCodeVersion: mock(() => Promise.resolve('1.91.0')),
  }))

  await mock.module('../src/clients/github-client', () => ({
    GitHubClient: class {
      private readonly auth: { githubToken?: string }
      private readonly config: { githubApiBaseUrl?: string }

      constructor(auth?: { githubToken?: string }, config?: { githubApiBaseUrl?: string }) {
        this.auth = auth ?? {}
        this.config = config ?? {}
      }

      getGitHubUser = () => {
        state.githubUserTokens.push(this.auth.githubToken)
        state.githubUserApiBaseUrls.push(this.config.githubApiBaseUrl)
        const failure = state.githubUserFailuresByToken.get(this.auth.githubToken ?? '')
        return failure ? Promise.reject(failure) : mockGetGitHubUser()
      }

      getDeviceCode = () => Promise.resolve({ user_code: '1234', verification_uri: 'http://test', device_code: 'dc', expires_in: 60, interval: 1 })
      pollAccessToken = mockPollAccessToken
      getCopilotToken = () => {
        state.copilotTokenTokens.push(this.auth.githubToken)
        const failure = state.copilotTokenFailuresByToken.get(this.auth.githubToken ?? '')
        return failure ? Promise.reject(failure) : mockGetCopilotToken()
      }

      getCopilotUsage = () => {
        state.copilotUsageTokens.push(this.auth.githubToken)
        state.copilotUsageApiBaseUrls.push(this.config.githubApiBaseUrl)
        const quota = { entitlement: 0, overage_permitted: false, percent_remaining: 0, remaining: 0, unlimited: false }
        return Promise.resolve({ copilot_plan: 'individual', quota_reset_date: '2099-01-01', quota_snapshots: { chat: quota, completions: quota, premium_interactions: quota } })
      }
    },
  }))

  // Dynamic imports must follow mock.module() so the modules bind to the mocked clients.
  const { PATHS, ensurePaths } = await import('../src/lib/paths')
  const originalPaths = { ...PATHS }
  const { beginAccountManagementTransaction } = await import('../src/lib/account-management-transaction')
  const { auth } = await import('../src/auth')
  const { checkUsage } = await import('../src/check-usage')
  const { start } = await import('../src/start')
  const { prepareGitHubCredential, readGitHubCredential, writeGitHubCredential } = await import('../src/lib/credentials')
  const { finalizePendingGitHubCredentialMigration, setupAuthTokens, setupGitHubToken, setupRuntimeOverrideTokens } = await import('../src/lib/token')
  const { HTTPError } = await import('../src/lib/error')
  const { authStore, getCurrentAccountName, getCurrentAccountRuntime, getCurrentRoutedAccountName, modelCache, rebindAccountTarget, resetAccountRuntimes, resolveRequestAccountRuntime } = await import('../src/state')
  const { getCachedConfig, readConfig } = await import('../src/lib/config')

  const originalFetch = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout

  type AuthArgs = Parameters<NonNullable<typeof auth.run>>[0]['args']
  type CheckUsageArgs = Parameters<NonNullable<typeof checkUsage.run>>[0]['args']
  type StartArgs = Parameters<NonNullable<typeof start.run>>[0]['args']

  function resetStores() {
    resetAccountRuntimes()
    Object.assign(authStore, {
      githubToken: undefined,
      copilotToken: undefined,
      copilotApiBase: undefined,
      gheDomain: undefined,
      githubLogin: undefined,
      githubValidatedAt: undefined,
      accountType: 'individual',
      manualApprove: false,
      rateLimitWait: false,
      showToken: false,
      rateLimitSeconds: undefined,
      upstreamTimeoutSeconds: undefined,
    })
    modelCache.clearModels()
    modelCache.clearVSCodeVersion()
  }

  function makeAuthArgs(overrides: Partial<AuthArgs> = {}): AuthArgs {
    const args = { '_': [], 'verbose': false, 'v': false, 'account': undefined, 'show-token': false, 'ghe-domain': undefined, 'ghe': undefined, ...overrides }
    args.v = args.verbose
    args.ghe = args['ghe-domain']
    return args as AuthArgs
  }

  function makeStartArgs(overrides: Partial<StartArgs> = {}): StartArgs {
    const args = {
      '_': [],
      'port': '4141',
      'p': '4141',
      'verbose': false,
      'v': false,
      'account-type': 'individual',
      'a': 'individual',
      'manual': false,
      'rate-limit': undefined,
      'r': undefined,
      'wait': false,
      'w': false,
      'github-token': undefined,
      'g': undefined,
      'claude-code': false,
      'c': false,
      'show-token': false,
      'proxy-env': false,
      'idle-timeout': '120',
      'upstream-timeout': '1800',
      'upstream-queue-concurrency': undefined,
      'upstream-queue-retries': undefined,
      'upstream-recovery-budget': undefined,
      'upstream-queue-base-delay': undefined,
      'upstream-queue-max-delay': undefined,
      'ghe-domain': undefined,
      'ghe': undefined,
      'dump-failed-payloads': false,
      'D': false,
      ...overrides,
    }
    args.p = args.port
    args.v = args.verbose
    args.a = args['account-type']
    args.r = args['rate-limit']
    args.w = args.wait
    args.g = args['github-token']
    args.c = args['claude-code']
    args.ghe = args['ghe-domain']
    args.D = args['dump-failed-payloads']
    return args as StartArgs
  }

  async function runStartCommand(args: StartArgs = makeStartArgs()): Promise<void> {
    const sigintListeners = new Set(process.listeners('SIGINT'))
    const sigtermListeners = new Set(process.listeners('SIGTERM'))
    const runtime = getCurrentAccountRuntime()
    const originalTarget = runtime.target
    const fetchModels = async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.pathname !== '/models')
        throw new Error(`Unexpected request in token migration test: ${url}`)
      return Response.json({ data: [], object: 'list' })
    }
    // Startup creates new targets for named accounts, so their transports also need this fixture.
    globalThis.fetch = fetchModels as typeof fetch
    rebindAccountTarget(runtime, { fetch: globalThis.fetch })
    globalThis.setTimeout = ((..._args: Parameters<typeof setTimeout>) => 1 as unknown as ReturnType<typeof setTimeout>) as typeof setTimeout
    globalThis.clearTimeout = ((..._args: Parameters<typeof clearTimeout>) => {}) as typeof clearTimeout
    const banner = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await start.run!({ rawArgs: [], args, cmd: start })
    }
    finally {
      banner.mockRestore()
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
      globalThis.fetch = originalFetch
      rebindAccountTarget(runtime, originalTarget)
      for (const listener of process.listeners('SIGINT')) {
        if (!sigintListeners.has(listener))
          process.removeListener('SIGINT', listener as () => void)
      }
      for (const listener of process.listeners('SIGTERM')) {
        if (!sigtermListeners.has(listener))
          process.removeListener('SIGTERM', listener as () => void)
      }
    }
  }

  async function stagePendingReplacement(replacementDomain: string) {
    await fs.writeFile(PATHS.CONFIG_PATH, JSON.stringify({ githubToken: 'legacy-token', gheDomain: 'old.ghe.com', smallModel: 'gpt-5-mini' }))
    await prepareGitHubCredential()
    await fs.writeFile(`${PATHS.CONFIG_MIGRATION_BACKUP_PATH}.replacement.json`, JSON.stringify({
      version: 1,
      legacyTokenDigest: createHash('sha256').update('legacy-token').digest('hex'),
      replacementTokenDigest: createHash('sha256').update('replacement-token').digest('hex'),
    }))
    await writeGitHubCredential('replacement-token', replacementDomain)
  }

  beforeEach(async () => {
    Object.assign(PATHS, testPaths)
    await fs.rm(tempDir, { recursive: true, force: true })
    await fs.mkdir(tempDir, { recursive: true })
    resetStores()
    state.listenFailure = undefined
    state.githubUserFailure = undefined
    state.copilotTokenFailure = undefined
    state.githubUserFailuresByToken.clear()
    state.copilotTokenFailuresByToken.clear()
    mockPollAccessToken.mockClear()
    mockGetGitHubUser.mockClear()
    mockGetCopilotToken.mockClear()
    for (const fn of Object.values(logs)) fn.mockClear()
    state.githubUserTokens.length = 0
    state.githubUserApiBaseUrls.length = 0
    state.copilotTokenTokens.length = 0
    state.copilotUsageTokens.length = 0
    state.copilotUsageApiBaseUrls.length = 0
    listenCalls.length = 0
    serverOptions.length = 0
  })

  afterEach(() => {
    Object.assign(PATHS, originalPaths)
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  })

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  return {
    tempDir,
    PATHS,
    ensurePaths,
    logs,
    listenCalls,
    serverOptions,
    state,
    mockPollAccessToken,
    mockGetGitHubUser,
    mockGetCopilotToken,
    beginAccountManagementTransaction,
    prepareGitHubCredential,
    readGitHubCredential,
    writeGitHubCredential,
    finalizePendingGitHubCredentialMigration,
    setupAuthTokens,
    setupGitHubToken,
    setupRuntimeOverrideTokens,
    HTTPError,
    authStore,
    getCurrentAccountName,
    getCurrentRoutedAccountName,
    resolveRequestAccountRuntime,
    getCachedConfig,
    readConfig,
    resetStores,
    makeAuthArgs,
    makeStartArgs,
    runAuthCommand: (args: AuthArgs = makeAuthArgs()) => auth.run!({ rawArgs: [], args, cmd: auth }),
    runCheckUsageCommand: () => checkUsage.run!({ rawArgs: [], args: { _: [] } as unknown as CheckUsageArgs, cmd: checkUsage }),
    runStartCommand,
    stagePendingReplacement,
    writeJson: (filePath: string, value: unknown) => fs.writeFile(filePath, JSON.stringify(value)),
    readJson: async (filePath: string) => JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown,
  }
}
