import process from 'node:process'
import { afterEach, expect, mock, test } from 'bun:test'

import { getMscToken, listMscAccounts, MscAuthError, rejectMscToken, resetMscTokenCache, setMsalBrokerLoader, signInMscAccount } from '~/clients/msc-auth'
import { BROKER_ACCOUNT, brokerResult, createTestBroker, LOKI } from './helpers/m365'

afterEach(() => setMsalBrokerLoader())

test('shares a silent acquisition and refreshes once for concurrent force-refresh callers', async () => {
  const silent = mock(async ({ forceRefresh }: { forceRefresh?: boolean }) => brokerResult(BROKER_ACCOUNT, forceRefresh ? 'new' : 'old'))
  setMsalBrokerLoader(async () => createTestBroker({ acquireTokenSilent: silent }))
  const first = await Promise.all([getMscToken(LOKI), getMscToken(LOKI)])
  expect(first.map(token => token.accessToken)).toEqual(['old', 'old'])
  expect((await getMscToken(LOKI)).accessToken).toBe('old')
  expect(silent).toHaveBeenCalledTimes(1)
  const forced = { ...LOKI, forceRefresh: true }
  const refreshed = await Promise.all([getMscToken(forced), getMscToken(forced), getMscToken(LOKI)])
  expect(refreshed.map(token => token.accessToken)).toEqual(['new', 'new', 'new'])
  expect(silent).toHaveBeenCalledTimes(2)
  expect((await getMscToken(LOKI)).accessToken).toBe('new')
})

test('refreshes near expiry and isolates each credential tuple', async () => {
  let issuance = 0
  setMsalBrokerLoader(async () => createTestBroker({ acquireTokenSilent: async ({ account }) => ({
    ...brokerResult(account, `${++issuance}`),
    expiresOn: new Date(Date.now() + (issuance === 1 ? 60_000 : 3_600_000)),
  }) }))
  expect((await getMscToken(LOKI)).accessToken).toBe('1')
  expect((await getMscToken(LOKI)).accessToken).toBe('2')
  expect((await getMscToken({ ...LOKI, scope: 'api://another/.default' })).accessToken).toBe('3')
  expect((await getMscToken({ ...LOKI, clientId: 'different' })).accessToken).toBe('4')
  expect((await getMscToken({ ...LOKI, tenantId: 'different' })).accessToken).toBe('5')
  expect((await getMscToken({ ...LOKI, account: BROKER_ACCOUNT.homeAccountId })).accessToken).toBe('6')
  expect((await getMscToken({ ...LOKI, upn: BROKER_ACCOUNT.username })).accessToken).toBe('7')
  expect((await getMscToken(LOKI)).accessToken).toBe('2')
  resetMscTokenCache()
  expect((await getMscToken(LOKI)).accessToken).toBe('8')
})

test('prefers the sole tenant match but never falls back on an explicit selector', async () => {
  const other = { ...BROKER_ACCOUNT, tenantId: 'other-tenant', homeAccountId: 'other-account' }
  setMsalBrokerLoader(async () => createTestBroker({ getAllAccounts: async () => [other, BROKER_ACCOUNT] }))
  expect((await getMscToken(LOKI)).homeAccountId).toBe(BROKER_ACCOUNT.homeAccountId)
  expect((await getMscToken({ ...LOKI, account: 'OTHER-ACCOUNT' })).homeAccountId).toBe(other.homeAccountId)
  await expect(getMscToken({ ...LOKI, account: 'operator' })).rejects.toThrow('No Windows broker account matches')
  await expect(getMscToken({ ...LOKI, upn: BROKER_ACCOUNT.username.toUpperCase() })).rejects.toThrow('Multiple Windows broker accounts match the email')
  await expect(getMscToken({ ...LOKI, tenantId: 'missing' })).rejects.toThrow('Multiple Windows broker accounts are available')
})

test('lists tenant-aware identities and performs interactive account selection', async () => {
  const interactive = mock(createTestBroker().acquireTokenInteractive)
  setMsalBrokerLoader(async () => createTestBroker({ acquireTokenInteractive: interactive }))
  const account = { upn: BROKER_ACCOUNT.username, homeAccountId: BROKER_ACCOUNT.homeAccountId, environment: BROKER_ACCOUNT.environment, tenantId: BROKER_ACCOUNT.tenantId }
  expect(await listMscAccounts(LOKI)).toEqual([account])
  expect(await signInMscAccount({ ...LOKI, upn: account.upn })).toEqual(account)
  expect(interactive).toHaveBeenCalledWith(expect.objectContaining({ scopes: [LOKI.scope], prompt: 'select_account', loginHint: account.upn }))
})

test('rejects on non-Windows before loading optional native modules', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
  try {
    await expect(getMscToken(LOKI)).rejects.toMatchObject({ name: 'MscAuthError', code: 'platform' })
  }
  finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('does not poison later acquisitions when the optional broker fails to load', async () => {
  let calls = 0
  setMsalBrokerLoader(async () => {
    if (++calls === 1)
      throw new MscAuthError('Reinstall with optional dependencies.', 'broker')
    return createTestBroker()
  })
  await expect(getMscToken(LOKI)).rejects.toMatchObject({ name: 'MscAuthError', code: 'broker' })
  expect((await getMscToken(LOKI)).accessToken).toBe('test-token')
})

test('fails fast when broker re-issues a rejected token and evicts it from cache', async () => {
  let calls = 0
  setMsalBrokerLoader(async () => createTestBroker({
    acquireTokenSilent: async ({ account }) => brokerResult(account, ++calls <= 2 ? 'bad-token' : 'good-token'),
  }))
  expect((await getMscToken(LOKI)).accessToken).toBe('bad-token')
  await expect(getMscToken({ ...LOKI, forceRefresh: true, rejectedToken: 'bad-token' }))
    .rejects
    .toMatchObject({ name: 'MscAuthError', code: 'token' })
  // Subsequent normal acquisition must not serve the rejected token from cache.
  expect((await getMscToken(LOKI)).accessToken).toBe('good-token')
  rejectMscToken('good-token')
  // Next acquisition must call the broker again (cache evicted) and reject if the same token returns.
  calls = 2
  await expect(getMscToken(LOKI)).rejects.toMatchObject({ name: 'MscAuthError', code: 'token' })
})

test('rejects tokens returned for a different account or tenant than requested', async () => {
  const wrongAccount = { ...BROKER_ACCOUNT, homeAccountId: 'wrong.tenant', username: 'other@example.com' }
  setMsalBrokerLoader(async () => createTestBroker({
    acquireTokenSilent: async () => brokerResult(wrongAccount, 'wrong-account-token'),
  }))
  await expect(getMscToken({ ...LOKI, account: BROKER_ACCOUNT.homeAccountId }))
    .rejects
    .toMatchObject({ name: 'MscAuthError', code: 'accounts' })

  setMsalBrokerLoader(async () => createTestBroker({
    acquireTokenSilent: async ({ account }) => ({
      ...brokerResult(account, 'wrong-tenant-token'),
      tenantId: '99999999-9999-4999-8999-999999999999',
    }),
  }))
  await expect(getMscToken(LOKI))
    .rejects
    .toMatchObject({ name: 'MscAuthError', code: 'accounts' })
})
