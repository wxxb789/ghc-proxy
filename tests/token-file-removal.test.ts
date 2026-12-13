import { Buffer } from 'node:buffer'
import fs from 'node:fs/promises'
import { describe, expect, test } from 'bun:test'

import { createTokenMigrationHarness } from './_token-migration-harness'

const h = await createTokenMigrationHarness()
const {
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
  runAuthCommand,
  runCheckUsageCommand,
  runStartCommand,
  stagePendingReplacement,
  writeJson,
  readJson,
} = h

const readConfigJson = () => readJson(PATHS.CONFIG_PATH)
const expectNoBackup = () => expect(fs.access(PATHS.CONFIG_MIGRATION_BACKUP_PATH)).rejects.toThrow()
const expectNoReplacementJournal = () => expect(fs.access(`${PATHS.CONFIG_MIGRATION_BACKUP_PATH}.replacement.json`)).rejects.toThrow()

describe('GitHub credential migration — CLI commands & routing bootstrap', () => {
  test('ensurePaths() creates APP_DIR', async () => {
    await ensurePaths()
    expect(PATHS.APP_DIR).toBe(h.tempDir)
    expect(await fs.access(PATHS.APP_DIR).then(() => true, () => false)).toBe(true)
  })

  test('start rolls back an interrupted account-management transaction before loading config', async () => {
    await writeJson(PATHS.CONFIG_PATH, { smallModel: 'gpt-5-mini' })
    await writeGitHubCredential('default-token')
    await beginAccountManagementTransaction(PATHS)
    await writeJson(PATHS.CONFIG_PATH, { accountRouting: { baseHostname: 'localhost', defaultAccount: 'missing', hostnames: {} } })

    await runStartCommand()

    expect(logs.debug).toHaveBeenCalledWith(expect.stringContaining('Migrated legacy account'))
    expect(logs.info).not.toHaveBeenCalledWith(expect.stringContaining('Migrated legacy account'))
    expect(await readConfigJson()).toEqual({
      smallModel: 'gpt-5-mini',
      accountRouting: { baseHostname: 'localhost', defaultAccount: 'default', hostnames: { 'default-account.localhost': 'default' } },
    })
    await expect(fs.access(PATHS.ACCOUNT_MANAGEMENT_JOURNAL_PATH)).rejects.toThrow()
    expect(listenCalls).toEqual([4141])
  })

  test('auth writes an explicitly named account without replacing the active account', async () => {
    await writeGitHubCredential('default-token')
    await runAuthCommand(makeAuthArgs({ 'account': 'account1', 'ghe-domain': 'corp.ghe.com' }))

    expect(logs.info).toHaveBeenCalledWith('Not logged in, getting new access token')
    expect(logs.info).toHaveBeenCalledWith('Please enter the code "1234" in http://test')
    expect(await readGitHubCredential()).toMatchObject({ accountName: 'default', githubToken: 'default-token' })
    expect(await readGitHubCredential(PATHS, 'account1')).toMatchObject({ accountName: 'account1', githubToken: 'new-test-token', gheDomain: 'corp.ghe.com' })
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.corp.ghe.com'])
    await expect(fs.access(PATHS.CONFIG_PATH)).rejects.toThrow()
  })

  test('auth without --account preserves the active named account GHE tenant', async () => {
    await writeGitHubCredential('primary-token', 'corp.ghe.com', PATHS, 'primary')
    await runAuthCommand()

    expect(mockPollAccessToken).toHaveBeenCalledTimes(1)
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.corp.ghe.com'])
    expect(await readGitHubCredential()).toMatchObject({ accountName: 'primary', githubToken: 'new-test-token', gheDomain: 'corp.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'corp.ghe.com' })
  })

  test('check-usage preserves the active named account GHE tenant', async () => {
    await writeGitHubCredential('primary-token', 'corp.ghe.com', PATHS, 'primary')
    await runCheckUsageCommand()

    expect(mockPollAccessToken).not.toHaveBeenCalled()
    expect(state.githubUserTokens).toEqual(['primary-token'])
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.corp.ghe.com'])
    expect(state.copilotUsageTokens).toEqual(['primary-token'])
    expect(state.copilotUsageApiBaseUrls).toEqual(['https://api.corp.ghe.com'])
    expect(await readGitHubCredential()).toMatchObject({ accountName: 'primary', githubToken: 'primary-token', gheDomain: 'corp.ghe.com' })
    await expect(fs.access(PATHS.CONFIG_PATH)).rejects.toThrow()
  })

  test('start automatically migrates the legacy default account to named routing', async () => {
    await writeGitHubCredential('default-token', 'corp.ghe.com')
    await runStartCommand()

    expect(mockPollAccessToken).not.toHaveBeenCalled()
    expect(state.githubUserTokens).toEqual(['default-token'])
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.corp.ghe.com'])
    expect(state.copilotTokenTokens).toEqual(['default-token'])
    expect(await readGitHubCredential()).toMatchObject({ accountName: 'default', githubToken: 'default-token', gheDomain: 'corp.ghe.com' })

    const firstManager = (serverOptions[0] as { accountManager: { getRoutingSummary: () => unknown, stop: () => Promise<void> } }).accountManager
    expect(firstManager.getRoutingSummary()).toEqual({ baseHostname: 'localhost', defaultAccount: 'default', routingEnabled: true })
    expect(resolveRequestAccountRuntime(new Request('http://localhost/token'))?.name).toBe('default')
    expect(resolveRequestAccountRuntime(new Request('http://default-account.localhost/token'))?.name).toBe('default')
    expect(await readConfigJson()).toMatchObject({
      accountRouting: { baseHostname: 'localhost', defaultAccount: 'default', hostnames: { 'default-account.localhost': 'default' } },
    })

    await firstManager.stop()
    resetStores()
    serverOptions.length = 0
    listenCalls.length = 0
    await runStartCommand()

    expect(getCurrentAccountName()).toBe('default')
    expect((serverOptions[0] as { accountManager: { getRoutingSummary: () => unknown } }).accountManager.getRoutingSummary())
      .toEqual({ baseHostname: 'localhost', defaultAccount: 'default', routingEnabled: true })
  })

  test('start preserves an existing named account during automatic routing migration', async () => {
    await writeGitHubCredential('primary-token', 'corp.ghe.com', PATHS, 'primary')
    await runStartCommand()

    expect(await readGitHubCredential()).toMatchObject({ accountName: 'primary', githubToken: 'primary-token' })
    expect(await readConfigJson()).toMatchObject({
      accountRouting: { baseHostname: 'localhost', defaultAccount: 'primary', hostnames: { 'default-account.localhost': 'primary' } },
    })
    await (serverOptions[0] as { accountManager: { stop: () => Promise<void> } }).accountManager.stop()
  })

  test('start keeps multi-account credentials in legacy mode until routing is configured explicitly', async () => {
    await writeGitHubCredential('primary-token', undefined, PATHS, 'primary')
    await writeGitHubCredential('account1-token', 'corp.ghe.com', PATHS, 'account1')
    await runStartCommand()

    expect(state.githubUserTokens).toEqual(['primary-token'])
    expect(state.copilotTokenTokens).toEqual(['primary-token'])
    expect(await readGitHubCredential(PATHS, 'primary')).toMatchObject({ githubToken: 'primary-token' })
    expect(await readGitHubCredential(PATHS, 'account1')).toMatchObject({ githubToken: 'account1-token', gheDomain: 'corp.ghe.com' })
    await expect(fs.access(PATHS.CONFIG_PATH)).rejects.toThrow()
    expect(serverOptions[0]).toMatchObject({ accountManager: undefined })
    expect(listenCalls).toEqual([4141])
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('multiple accounts without accountRouting'))
  })

  test('start does not listen when automatic routing migration cannot persist config', async () => {
    const invalidConfig = '{ invalid config'
    await fs.writeFile(PATHS.CONFIG_PATH, invalidConfig)
    await writeGitHubCredential('default-token')

    await expect(runStartCommand()).rejects.toThrow('Could not enable named-account routing')
    expect(await fs.readFile(PATHS.CONFIG_PATH, 'utf8')).toBe(invalidConfig)
    await expect(fs.access(PATHS.ACCOUNT_MANAGEMENT_JOURNAL_PATH)).rejects.toThrow()
    expect(serverOptions).toEqual([])
    expect(listenCalls).toEqual([])
    expect(getCurrentRoutedAccountName()).toBeUndefined()
  })

  test('keeps legacy mode when the active account name cannot be routed safely', async () => {
    await writeJson(PATHS.CREDENTIALS_PATH, {
      version: 1,
      activeAccount: 'legacy account',
      accounts: { 'legacy account': { githubToken: Buffer.from('legacy-token').toString('base64') } },
    })
    await runStartCommand()

    expect(serverOptions[0]).toMatchObject({ accountManager: undefined })
    expect(authStore.githubToken).toBe('legacy-token')
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('active legacy account name is not routing-compatible'))
  })

  test('start initializes every routed account and keeps the explicit default active outside requests', async () => {
    await writeGitHubCredential('primary-token', undefined, PATHS, 'primary')
    await writeGitHubCredential('account1-token', 'corp.ghe.com', PATHS, 'account1')
    const store = await readJson(PATHS.CREDENTIALS_PATH) as { activeAccount: string }
    store.activeAccount = 'account1'
    await writeJson(PATHS.CREDENTIALS_PATH, store)
    await writeJson(PATHS.CONFIG_PATH, {
      accountRouting: { baseHostname: 'localhost', defaultAccount: 'primary', hostnames: { 'primary.localhost': 'primary', 'account1.localhost': 'account1' } },
    })

    await runStartCommand()

    expect(logs.debug).toHaveBeenCalledWith('Initializing GitHub account "primary"')
    expect(logs.info).not.toHaveBeenCalledWith(expect.stringContaining('Initializing GitHub account'))
    expect(state.githubUserTokens).toEqual(['primary-token', 'account1-token'])
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.github.com', 'https://api.corp.ghe.com'])
    expect(state.copilotTokenTokens).toEqual(['primary-token', 'account1-token'])
    expect(getCurrentAccountName()).toBe('primary')
    expect(authStore.githubToken).toBe('primary-token')
    expect(listenCalls).toEqual([4141])
    expect(serverOptions[0]).toMatchObject({ accountManager: expect.any(Object) })
  })

  test('start cleans up routed account resources when the listener cannot start', async () => {
    await writeGitHubCredential('default-token')
    await writeJson(PATHS.CONFIG_PATH, {
      accountRouting: { baseHostname: 'localhost', defaultAccount: 'default', hostnames: { 'default.localhost': 'default' } },
    })
    state.listenFailure = new Error('address already in use')

    await expect(runStartCommand()).rejects.toThrow('address already in use')
    const options = serverOptions[0] as { accountManager: { beginAddAccount: (input: unknown) => Promise<unknown> } }
    await expect(options.accountManager.beginAddAccount({ accountName: 'account1', hostname: 'account1.localhost' })).rejects.toThrow('shutting down')
    expect(getCurrentAccountName()).toBe('default')
  })

  test('restart preserves the configured default instead of the credential-store active account', async () => {
    await writeJson(PATHS.CREDENTIALS_PATH, {
      version: 1,
      activeAccount: 'account1',
      accounts: {
        default: { githubToken: Buffer.from('default-token').toString('base64') },
        account1: { githubToken: Buffer.from('account1-token').toString('base64') },
      },
    })
    await writeJson(PATHS.CONFIG_PATH, {
      accountRouting: { baseHostname: 'localhost', defaultAccount: 'default', hostnames: { 'default.localhost': 'default', 'account1.localhost': 'account1' } },
    })

    await runStartCommand()
    resetStores()
    state.githubUserTokens.length = 0
    state.copilotTokenTokens.length = 0
    listenCalls.length = 0
    await runStartCommand()

    expect(state.githubUserTokens).toEqual(['default-token', 'account1-token'])
    expect(state.copilotTokenTokens).toEqual(['default-token', 'account1-token'])
    expect(getCurrentAccountName()).toBe('default')
    expect(authStore.githubToken).toBe('default-token')
    expect(listenCalls).toEqual([4141])
  })

  test.each([
    {
      name: 'start rejects account routing that names a missing credential',
      hostnames: { 'missing.localhost': 'missing' },
      args: {},
      expectedError: 'selects missing account "missing"',
    },
    {
      name: 'start rejects an ambiguous global token override in account-routing mode',
      hostnames: { 'default.localhost': 'default' },
      args: { 'github-token': 'runtime-override-token' },
      expectedError: '--github-token cannot be used with accountRouting',
    },
  ])('$name', async ({ hostnames, args, expectedError }) => {
    await writeGitHubCredential('default-token')
    await writeJson(PATHS.CONFIG_PATH, { accountRouting: { baseHostname: 'localhost', defaultAccount: 'default', hostnames } })

    await expect(runStartCommand(makeStartArgs(args))).rejects.toThrow(expectedError)
    expect(state.githubUserTokens).toEqual([])
    expect(state.copilotTokenTokens).toEqual([])
    expect(listenCalls).toEqual([])
  })
})

describe('GitHub credential migration — legacy token migration & recovery', () => {
  test('valid legacy credential migrates after GitHub and Copilot validation', async () => {
    await writeJson(PATHS.CONFIG_PATH, { githubToken: 'legacy-token', gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await readConfig()
    authStore.gheDomain = getCachedConfig().gheDomain

    const cleanup = await setupAuthTokens()
    cleanup()

    expect(mockGetGitHubUser).toHaveBeenCalledTimes(1)
    expect(mockGetCopilotToken).toHaveBeenCalledTimes(1)
    expect(mockPollAccessToken).not.toHaveBeenCalled()
    expect(authStore.githubToken).toBe('legacy-token')
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'legacy-token', gheDomain: 'corp.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await expectNoBackup()
  })

  test.each([
    {
      name: 'GitHub identity failure preserves the original config and full backup',
      failAt: 'github' as const,
      expectedCopilotCalls: 0,
    },
    {
      name: 'Copilot token failure preserves the original config and full backup',
      failAt: 'copilot' as const,
      expectedCopilotCalls: 1,
    },
  ])('$name', async ({ failAt, expectedCopilotCalls }) => {
    const legacyConfig = '{\n  "githubToken": "legacy-token",\n  "smallModel": "gpt-5-mini"\n}\n'
    await fs.writeFile(PATHS.CONFIG_PATH, legacyConfig)
    await readConfig()
    if (failAt === 'github')
      state.githubUserFailure = new HTTPError(401, { error: { message: 'bad credentials', type: 'authentication_error' } })
    else
      state.copilotTokenFailure = new HTTPError(403, { error: { message: 'copilot unavailable', type: 'authentication_error' } })

    await expect(setupAuthTokens()).rejects.toThrow('migration backup')
    expect(mockPollAccessToken).not.toHaveBeenCalled()
    expect(mockGetCopilotToken).toHaveBeenCalledTimes(expectedCopilotCalls)
    expect(await fs.readFile(PATHS.CONFIG_PATH, 'utf8')).toBe(legacyConfig)
    expect(await fs.readFile(PATHS.CONFIG_MIGRATION_BACKUP_PATH, 'utf8')).toBe(legacyConfig)
  })

  test('a pending migration resumes without device login and completes idempotently', async () => {
    await writeJson(PATHS.CONFIG_PATH, { githubToken: 'legacy-token' })
    await readConfig()
    state.copilotTokenFailure = new Error('temporary failure')
    await expect(setupAuthTokens()).rejects.toThrow('migration backup')
    const stagedCredentials = await fs.readFile(PATHS.CREDENTIALS_PATH, 'utf8')

    resetStores()
    state.copilotTokenFailure = undefined
    mockPollAccessToken.mockClear()
    await readConfig()

    const cleanup = await setupAuthTokens()
    cleanup()

    expect(mockPollAccessToken).not.toHaveBeenCalled()
    expect(await fs.readFile(PATHS.CREDENTIALS_PATH, 'utf8')).toBe(stagedCredentials)
    expect(await readConfigJson()).toEqual({})
    await expectNoBackup()
  })

  test('new login writes only the credential store', async () => {
    await writeJson(PATHS.CONFIG_PATH, { gheDomain: 'corp.ghe.com' })
    await readConfig()
    authStore.gheDomain = 'corp.ghe.com'

    await finalizePendingGitHubCredentialMigration(await setupGitHubToken({ force: true }))

    expect(mockPollAccessToken).toHaveBeenCalledTimes(1)
    expect(mockGetCopilotToken).not.toHaveBeenCalled()
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'new-test-token', gheDomain: 'corp.ghe.com' })
    const configContent = await fs.readFile(PATHS.CONFIG_PATH, 'utf8')
    expect(configContent).not.toContain('new-test-token')
    expect(JSON.parse(configContent)).toEqual({ gheDomain: 'corp.ghe.com' })
  })

  test.each([
    { name: 'forced login completes a valid legacy migration before replacing the credential', legacyInvalid: false, expectedCopilotTokens: ['legacy-token'] },
    { name: 'forced login replaces an invalid legacy credential only after validating the new credential', legacyInvalid: true, expectedCopilotTokens: ['new-test-token'] },
  ])('$name', async ({ legacyInvalid, expectedCopilotTokens }) => {
    await writeJson(PATHS.CONFIG_PATH, { githubToken: 'legacy-token', gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await readConfig()
    authStore.gheDomain = 'corp.ghe.com'
    if (legacyInvalid)
      state.githubUserFailuresByToken.set('legacy-token', new HTTPError(401, { error: { message: 'expired legacy credential', type: 'authentication_error' } }))

    const githubSetup = await setupGitHubToken({ force: true })
    await finalizePendingGitHubCredentialMigration(githubSetup)

    expect(githubSetup.migrationPending).toBe(false)
    expect(state.githubUserTokens).toEqual(['legacy-token', 'new-test-token'])
    expect(state.copilotTokenTokens).toEqual([...expectedCopilotTokens])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'new-test-token', gheDomain: 'corp.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await expectNoBackup()
  })

  test('forced replacement keeps the legacy recovery path when the new Copilot token validation fails', async () => {
    const legacyConfig = JSON.stringify({ githubToken: 'legacy-token', smallModel: 'gpt-5-mini' })
    await fs.writeFile(PATHS.CONFIG_PATH, legacyConfig)
    await readConfig()
    state.githubUserFailuresByToken.set('legacy-token', new HTTPError(401, { error: { message: 'expired legacy credential', type: 'authentication_error' } }))
    state.copilotTokenFailuresByToken.set('new-test-token', new HTTPError(403, { error: { message: 'replacement has no Copilot access', type: 'authentication_error' } }))

    await expect(setupGitHubToken({ force: true })).rejects.toThrow('migration backup')
    expect(state.githubUserTokens).toEqual(['legacy-token', 'new-test-token'])
    expect(state.copilotTokenTokens).toEqual(['new-test-token'])
    expect(await fs.readFile(PATHS.CONFIG_PATH, 'utf8')).toBe(legacyConfig)
    expect(await fs.readFile(PATHS.CONFIG_MIGRATION_BACKUP_PATH, 'utf8')).toBe(legacyConfig)
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'legacy-token' })
  })

  test('replacement journal restart reuses the validated GHE credential and persists its tenant', async () => {
    await stagePendingReplacement('new.ghe.com')
    resetStores()
    await readConfig()
    authStore.gheDomain = getCachedConfig().gheDomain

    const cleanup = await setupAuthTokens()
    cleanup()

    expect(mockPollAccessToken).not.toHaveBeenCalled()
    expect(state.githubUserTokens).toEqual(['replacement-token'])
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.new.ghe.com'])
    expect(state.copilotTokenTokens).toEqual(['replacement-token'])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'replacement-token', gheDomain: 'new.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'new.ghe.com', smallModel: 'gpt-5-mini' })
    await expectNoBackup()
    await expectNoReplacementJournal()
  })

  test('start honors an explicit GHE override after recovering a pending replacement', async () => {
    await stagePendingReplacement('replacement.ghe.com')
    await runStartCommand(makeStartArgs({ 'ghe-domain': 'requested.ghe.com' }))

    expect(listenCalls).toEqual([4141])
    expect(serverOptions[0]).toMatchObject({ accountManager: undefined })
    expect(mockPollAccessToken).toHaveBeenCalledTimes(1)
    expect(state.githubUserTokens).toEqual(['replacement-token', 'new-test-token'])
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.replacement.ghe.com', 'https://api.requested.ghe.com'])
    expect(state.copilotTokenTokens).toEqual(['replacement-token', 'new-test-token', 'new-test-token'])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'new-test-token', gheDomain: 'requested.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'requested.ghe.com', smallModel: 'gpt-5-mini' })
    await expectNoBackup()
    await expectNoReplacementJournal()
  })

  test('auth keeps the recovered replacement when an explicit public switch fails', async () => {
    await stagePendingReplacement('replacement.ghe.com')
    state.copilotTokenFailuresByToken.set('new-test-token', new Error('requested tenant Copilot validation failed'))

    await expect(runAuthCommand(makeAuthArgs({ 'ghe-domain': '' }))).rejects.toThrow('explicit GHE tenant switch failed')
    expect(mockPollAccessToken).toHaveBeenCalledTimes(1)
    expect(state.githubUserTokens).toEqual(['replacement-token', 'new-test-token'])
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.replacement.ghe.com', 'https://api.github.com'])
    expect(state.copilotTokenTokens).toEqual(['replacement-token', 'new-test-token'])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'replacement-token', gheDomain: 'replacement.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'replacement.ghe.com', smallModel: 'gpt-5-mini' })
    await expectNoBackup()
    await expectNoReplacementJournal()
  })

  test('forced replacement completes after config cleanup but before backup deletion', async () => {
    await writeJson(PATHS.CONFIG_PATH, { githubToken: 'legacy-token', gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await prepareGitHubCredential()
    await writeJson(PATHS.CONFIG_PATH, { gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await readConfig()
    authStore.gheDomain = getCachedConfig().gheDomain
    state.githubUserFailuresByToken.set('legacy-token', new HTTPError(401, { error: { message: 'expired legacy credential', type: 'authentication_error' } }))

    const githubSetup = await setupGitHubToken({ force: true })
    expect(githubSetup.migrationPending).toBe(false)
    expect(state.githubUserTokens).toEqual(['legacy-token', 'new-test-token'])
    expect(state.copilotTokenTokens).toEqual(['new-test-token'])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'new-test-token', gheDomain: 'corp.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await expectNoBackup()
    await expectNoReplacementJournal()
  })

  test('runtime override migrates a valid legacy credential without persisting the override', async () => {
    await writeJson(PATHS.CONFIG_PATH, { githubToken: 'legacy-token', smallModel: 'gpt-5-mini' })
    await readConfig()
    authStore.githubToken = 'runtime-override-token'

    const cleanup = await setupRuntimeOverrideTokens()
    cleanup()

    expect(state.githubUserTokens).toEqual(['legacy-token'])
    expect(state.copilotTokenTokens).toEqual(['legacy-token', 'runtime-override-token'])
    expect(authStore.githubToken).toBe('runtime-override-token')
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'legacy-token' })
    expect(await readConfigJson()).toEqual({ smallModel: 'gpt-5-mini' })
    await expectNoBackup()
  })

  test('runtime override continues while preserving legacy recovery files when migration validation fails', async () => {
    const legacyConfig = JSON.stringify({ githubToken: 'legacy-token', smallModel: 'gpt-5-mini' })
    await fs.writeFile(PATHS.CONFIG_PATH, legacyConfig)
    await readConfig()
    authStore.githubToken = 'runtime-override-token'
    state.copilotTokenFailuresByToken.set('legacy-token', new Error('temporary migration failure'))

    const cleanup = await setupRuntimeOverrideTokens()
    cleanup()

    expect(state.copilotTokenTokens).toEqual(['legacy-token', 'runtime-override-token'])
    expect(authStore.githubToken).toBe('runtime-override-token')
    expect(await fs.readFile(PATHS.CONFIG_PATH, 'utf8')).toBe(legacyConfig)
    expect(await fs.readFile(PATHS.CONFIG_MIGRATION_BACKUP_PATH, 'utf8')).toBe(legacyConfig)
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'legacy-token' })
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('migration backup'))
  })

  test('auth command completes the legacy migration before replacing the credential', async () => {
    await writeJson(PATHS.CONFIG_PATH, { githubToken: 'legacy-token', gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await runAuthCommand(makeAuthArgs({ 'ghe-domain': 'corp.ghe.com' }))

    expect(mockPollAccessToken).toHaveBeenCalledTimes(1)
    expect(logs.success).toHaveBeenCalledWith('GitHub credential written to credentials.json')
    expect(authStore.githubToken).toBe('new-test-token')
    expect(state.githubUserTokens).toEqual(['legacy-token', 'new-test-token'])
    expect(state.copilotTokenTokens).toEqual(['legacy-token'])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'new-test-token', gheDomain: 'corp.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'corp.ghe.com', smallModel: 'gpt-5-mini' })
    await expectNoBackup()
  })

  test('start command migrates legacy state without persisting its runtime override', async () => {
    await writeJson(PATHS.CONFIG_PATH, { githubToken: 'legacy-token', smallModel: 'gpt-5-mini' })
    await runStartCommand(makeStartArgs({ 'github-token': 'runtime-override-token' }))

    expect(listenCalls).toEqual([4141])
    expect(mockPollAccessToken).not.toHaveBeenCalled()
    expect(authStore.githubToken).toBe('runtime-override-token')
    expect(state.githubUserTokens).toEqual(['legacy-token'])
    expect(state.copilotTokenTokens).toEqual(['legacy-token', 'runtime-override-token'])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'legacy-token' })
    const configContent = await fs.readFile(PATHS.CONFIG_PATH, 'utf8')
    const credentialsContent = await fs.readFile(PATHS.CREDENTIALS_PATH, 'utf8')
    expect(configContent).not.toContain('runtime-override-token')
    expect(credentialsContent).not.toContain('runtime-override-token')
    expect(JSON.parse(configContent)).toEqual({ smallModel: 'gpt-5-mini' })
    expect(serverOptions[0]).toMatchObject({ accountManager: undefined })
    await expectNoBackup()
  })

  test('start command warns and keeps recovery state when legacy validation fails', async () => {
    const legacyConfig = JSON.stringify({ githubToken: 'legacy-token', smallModel: 'gpt-5-mini' })
    await fs.writeFile(PATHS.CONFIG_PATH, legacyConfig)
    state.githubUserFailuresByToken.set('legacy-token', new HTTPError(401, { error: { message: 'bad credentials', type: 'authentication_error' } }))

    await runStartCommand(makeStartArgs({ 'github-token': 'runtime-override-token' }))

    expect(logs.warn).toHaveBeenCalled()
    expect(authStore.githubToken).toBe('runtime-override-token')
    expect(state.githubUserTokens).toEqual(['legacy-token'])
    expect(state.copilotTokenTokens).toEqual(['runtime-override-token'])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'legacy-token' })
    expect(await fs.readFile(PATHS.CONFIG_PATH, 'utf8')).toBe(legacyConfig)
    expect(await fs.readFile(PATHS.CONFIG_MIGRATION_BACKUP_PATH, 'utf8')).toBe(legacyConfig)
  })
})

describe('GHE domain-switch re-auth', () => {
  test('domain changed forces re-auth instead of reusing another tenant credential', async () => {
    await writeJson(PATHS.CONFIG_PATH, { gheDomain: 'corp.ghe.com' })
    await writeGitHubCredential('public-github-token', undefined)
    await readConfig()
    authStore.gheDomain = 'corp.ghe.com'

    await setupGitHubToken()

    expect(mockPollAccessToken).toHaveBeenCalledTimes(1)
    expect(authStore.githubToken).toBe('new-test-token')
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'new-test-token', gheDomain: 'corp.ghe.com' })
  })

  test('domain change validates and finalizes a legacy credential against its original tenant before re-auth', async () => {
    await writeJson(PATHS.CONFIG_PATH, { githubToken: 'legacy-token', gheDomain: 'old.ghe.com' })
    await readConfig()
    authStore.gheDomain = 'new.ghe.com'

    const githubSetup = await setupGitHubToken()

    expect(githubSetup.migrationPending).toBe(false)
    expect(state.githubUserTokens).toEqual(['legacy-token', 'new-test-token'])
    expect(state.githubUserApiBaseUrls).toEqual(['https://api.old.ghe.com', 'https://api.new.ghe.com'])
    expect(state.copilotTokenTokens).toEqual(['legacy-token'])
    expect(await readGitHubCredential()).toMatchObject({ githubToken: 'new-test-token', gheDomain: 'new.ghe.com' })
    expect(await readConfigJson()).toEqual({ gheDomain: 'new.ghe.com' })
    await expectNoBackup()
  })

  test.each([
    { name: 'matching GHE domain reuses the stored credential', config: { gheDomain: 'corp.ghe.com' }, token: 'existing-ghe-token', domain: 'corp.ghe.com' },
    { name: 'public GitHub credential is reused when both domains are absent', config: {}, token: 'public-github-token', domain: undefined },
  ])('$name', async ({ config, token, domain }) => {
    await writeJson(PATHS.CONFIG_PATH, config)
    await writeGitHubCredential(token, domain)
    await readConfig()
    if (domain)
      authStore.gheDomain = domain

    await setupGitHubToken()

    expect(mockPollAccessToken).not.toHaveBeenCalled()
    expect(authStore.githubToken).toBe(token)
  })
})
