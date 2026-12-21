import type { AccountInfo, AuthenticationResult, InteractiveRequest, SilentFlowRequest } from '@azure/msal-node'

import { createHash } from 'node:crypto'
import process from 'node:process'

interface MscBrokerOptions {
  clientId: string
  tenantId: string
}

export interface MscTokenOptions extends MscBrokerOptions {
  scope: string
  account?: string
  upn?: string
  forceRefresh?: boolean
  rejectedToken?: string
}

export interface MscToken {
  accessToken: string
  expiresOn: Date
  tenant: string
  username?: string
  homeAccountId?: string
  environment?: string
}

export interface MscAccount {
  upn: string
  homeAccountId: string
  environment: string
  tenantId: string
}

export class MscAuthError extends Error {
  readonly code: 'platform' | 'broker' | 'accounts' | 'token'

  constructor(message: string, code: MscAuthError['code'], options?: ErrorOptions) {
    super(message, options)
    this.name = 'MscAuthError'
    this.code = code
  }
}

type BrokerResult = Pick<AuthenticationResult, 'accessToken' | 'expiresOn' | 'account' | 'tenantId'>
export interface MsalBroker {
  getAllAccounts: () => Promise<AccountInfo[]>
  acquireTokenSilent: (request: SilentFlowRequest) => Promise<BrokerResult>
  acquireTokenInteractive: (request: InteractiveRequest) => Promise<BrokerResult>
}

export type MsalBrokerLoader = (options: MscBrokerOptions) => Promise<MsalBroker>

async function loadBroker({ clientId, tenantId }: MscBrokerOptions): Promise<MsalBroker> {
  if (process.platform !== 'win32')
    throw new MscAuthError('M365 authentication requires Windows Web Account Manager (WAM).', 'platform')

  try {
    const [{ AzureCloudInstance, PublicClientApplication }, { NativeBrokerPlugin }] = await Promise.all([
      import('@azure/msal-node'),
      import('@azure/msal-node-extensions'),
    ])
    const nativeBrokerPlugin = new NativeBrokerPlugin()
    if (!nativeBrokerPlugin.isBrokerAvailable)
      throw new MscAuthError('Windows Web Account Manager (WAM) is unavailable. Run ghc-proxy in a Windows desktop session.', 'broker')
    return new PublicClientApplication({
      auth: { clientId, authority: `${AzureCloudInstance.AzurePublic}/${encodeURIComponent(tenantId)}` },
      broker: { nativeBrokerPlugin },
    })
  }
  catch (cause) {
    if (cause instanceof MscAuthError)
      throw cause
    throw new MscAuthError('Could not load the Windows WAM broker. Reinstall ghc-proxy with optional dependencies and enable keytar’s install script.', 'broker', { cause })
  }
}

let brokerLoader = loadBroker
const brokers = new Map<string, Promise<MsalBroker>>()
const cachedTokens = new Map<string, MscToken>()
const inflight = new Map<string, { forced: boolean, promise: Promise<MscToken> }>()
const rejectedTokenDigests = new Map<string, number>()
const REFRESH_SKEW_MS = 5 * 60 * 1000
const REJECTED_TOKEN_TTL_MS = 10 * 60 * 1000
const MAX_REJECTED_TOKENS = 256

function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function pruneRejectedTokens(now = Date.now()): void {
  for (const [digest, expiresAt] of rejectedTokenDigests) {
    if (expiresAt <= now)
      rejectedTokenDigests.delete(digest)
  }
  while (rejectedTokenDigests.size > MAX_REJECTED_TOKENS) {
    const oldest = rejectedTokenDigests.keys().next().value
    if (oldest === undefined)
      break
    rejectedTokenDigests.delete(oldest)
  }
}

export function rejectMscToken(token: string): void {
  if (!token)
    return
  const now = Date.now()
  pruneRejectedTokens(now)
  const digest = tokenDigest(token)
  rejectedTokenDigests.delete(digest)
  rejectedTokenDigests.set(digest, now + REJECTED_TOKEN_TTL_MS)
  for (const [key, cached] of cachedTokens) {
    if (cached.accessToken === token)
      cachedTokens.delete(key)
  }
}

function isRejectedToken(token: string): boolean {
  if (rejectedTokenDigests.size === 0)
    return false
  const digest = tokenDigest(token)
  const expiresAt = rejectedTokenDigests.get(digest)
  if (expiresAt === undefined)
    return false
  if (expiresAt <= Date.now()) {
    rejectedTokenDigests.delete(digest)
    return false
  }
  return true
}

export function resetMscTokenCache(): void {
  cachedTokens.clear()
  inflight.clear()
  rejectedTokenDigests.clear()
}

/** Test hook: replace native broker loading; omit the loader to restore it. */
export function setMsalBrokerLoader(loader?: MsalBrokerLoader): void {
  brokerLoader = loader ?? loadBroker
  brokers.clear()
  resetMscTokenCache()
}

function getBroker(options: MscBrokerOptions): Promise<MsalBroker> {
  const key = JSON.stringify([options.clientId, options.tenantId])
  const existing = brokers.get(key)
  if (existing)
    return existing
  const pending = brokerLoader(options)
  brokers.set(key, pending)
  void pending.catch(() => {
    if (brokers.get(key) === pending)
      brokers.delete(key)
  })
  return pending
}

async function getAccounts(broker: MsalBroker): Promise<AccountInfo[]> {
  try {
    return await broker.getAllAccounts()
  }
  catch (cause) {
    throw new MscAuthError('Could not list Windows broker accounts. Sign in to your work account in Windows and try again.', 'accounts', { cause })
  }
}

function toAccount(account: AccountInfo): MscAccount {
  return { upn: account.username, homeAccountId: account.homeAccountId, environment: account.environment, tenantId: account.tenantId }
}

export async function listMscAccounts(options: MscBrokerOptions): Promise<MscAccount[]> {
  return (await getAccounts(await getBroker(options))).map(toAccount)
}

function selectAccount(accounts: readonly AccountInfo[], options: MscTokenOptions): AccountInfo {
  const selector = (options.account ?? options.upn)?.toLowerCase()
  if (selector) {
    const byId = options.account && accounts.find(account => account.homeAccountId.toLowerCase() === selector)
    if (byId)
      return byId
    const byUpn = accounts.filter(account => account.username.toLowerCase() === selector)
    if (byUpn.length === 1)
      return byUpn[0]
    throw new MscAuthError(byUpn.length > 1
      ? 'Multiple Windows broker accounts match the email. Select the exact home account ID in Dashboard Accounts.'
      : 'No Windows broker account matches the selected account. Choose or sign in to the intended account in Dashboard Accounts.', 'accounts')
  }
  const tenantId = options.tenantId.toLowerCase()
  const inTenant = accounts.filter(account => account.tenantId.toLowerCase() === tenantId)
  if (inTenant.length === 1)
    return inTenant[0]
  if (accounts.length === 1)
    return accounts[0]
  throw new MscAuthError(accounts.length
    ? 'Multiple Windows broker accounts are available. Select one in Dashboard Accounts or use --msc-auth-account.'
    : 'No Windows broker accounts are available. Sign in to your work account in Dashboard Accounts.', 'accounts')
}

export async function signInMscAccount(options: Pick<MscTokenOptions, 'clientId' | 'tenantId' | 'scope' | 'upn'>): Promise<MscAccount> {
  const broker = await getBroker(options)
  try {
    const result = await broker.acquireTokenInteractive({
      scopes: [options.scope],
      prompt: 'select_account',
      loginHint: options.upn,
      openBrowser: async () => {},
    })
    if (!result.account?.homeAccountId || !result.accessToken)
      throw new Error('WAM did not return an account and access token')
    resetMscTokenCache()
    return toAccount(result.account)
  }
  catch (cause) {
    throw new MscAuthError('Windows broker sign-in did not complete. Verify the configured application and sign in to your work account again.', 'token', { cause })
  }
}

function verifyReturnedIdentity(
  options: MscTokenOptions,
  selected: AccountInfo,
  identity: AccountInfo,
  returnedTenant: string,
): void {
  const selector = (options.account ?? options.upn)?.toLowerCase()
  if (selector) {
    const matchesId = options.account !== undefined
      && identity.homeAccountId.toLowerCase() === selector
    const matchesUpn = identity.username.toLowerCase() === selector
    if (!matchesId && !matchesUpn) {
      throw new MscAuthError('Windows broker returned a different account than selected. Check your account selection in Dashboard Accounts.', 'accounts')
    }
  }
  else if (
    selected.homeAccountId
    && identity.homeAccountId
    && identity.homeAccountId.toLowerCase() !== selected.homeAccountId.toLowerCase()
  ) {
    throw new MscAuthError('Windows broker returned a different account than selected. Check your account selection in Dashboard Accounts.', 'accounts')
  }
  if (
    returnedTenant
    && selected.tenantId
    && selected.tenantId.toLowerCase() === options.tenantId.toLowerCase()
    && returnedTenant.toLowerCase() !== options.tenantId.toLowerCase()
  ) {
    throw new MscAuthError('Windows broker returned a token for a different tenant than configured. Check your provider configuration.', 'accounts')
  }
}

async function acquire(options: MscTokenOptions): Promise<MscToken> {
  const broker = await getBroker(options)
  const account = selectAccount(await getAccounts(broker), options)
  let result: BrokerResult
  try {
    result = await broker.acquireTokenSilent({ account, scopes: [options.scope], forceRefresh: options.forceRefresh })
  }
  catch (cause) {
    throw new MscAuthError('Windows broker could not acquire a token for the selected account. Check its gateway access and sign in again in Dashboard Accounts.', 'token', { cause })
  }
  if (!result.accessToken || !result.expiresOn || !(result.expiresOn.getTime() > Date.now())) {
    throw new MscAuthError('Windows broker could not acquire a token for the selected account. Check its gateway access and sign in again in Dashboard Accounts.', 'token')
  }
  if (isRejectedToken(result.accessToken)) {
    throw new MscAuthError('Windows broker returned a token already rejected by the gateway. Check account/gateway authorization or sign in again in Dashboard Accounts.', 'token')
  }
  const identity = result.account ?? account
  const tenant = result.tenantId || identity.tenantId
  verifyReturnedIdentity(options, account, identity, tenant)
  return {
    accessToken: result.accessToken,
    expiresOn: result.expiresOn,
    tenant,
    username: identity.username,
    homeAccountId: identity.homeAccountId,
    environment: identity.environment,
  }
}

export async function getMscToken(options: MscTokenOptions): Promise<MscToken> {
  if (options.rejectedToken)
    rejectMscToken(options.rejectedToken)
  const key = JSON.stringify([options.clientId, options.scope, options.tenantId, options.account?.toLowerCase(), options.upn?.toLowerCase()])
  const pending = inflight.get(key)
  if (pending && (!options.forceRefresh || pending.forced))
    return pending.promise

  const cached = cachedTokens.get(key)
  if (!options.forceRefresh && cached && cached.expiresOn.getTime() - Date.now() > REFRESH_SKEW_MS && !isRejectedToken(cached.accessToken))
    return cached

  cachedTokens.delete(key)
  const acquireNext = async () => {
    if (pending)
      await pending.promise.catch(() => {})
    return acquire(options)
  }
  const promise = acquireNext().then((token) => {
    if (inflight.get(key)?.promise === promise)
      cachedTokens.set(key, token)
    return token
  }).finally(() => {
    if (inflight.get(key)?.promise === promise)
      inflight.delete(key)
  })
  inflight.set(key, { forced: options.forceRefresh === true, promise })
  return promise
}
