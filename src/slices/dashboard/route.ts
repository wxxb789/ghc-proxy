import type { EmbeddedUi } from './embedded-ui'
import type { DashboardQuotaCache } from './handler'
import type { DashboardMetadataRefreshService } from './metadata-refresh'

import type {
  AccountAuthenticationSession,
  AccountManagementSnapshot,
  AddAccountInput,
} from '~/accounts/manager'
import { Elysia } from 'elysia'

import { z } from 'zod'
import { AccountManagementError } from '~/accounts/manager'
import { signInMscAccount } from '~/clients/msc-auth'
import { writeConfigField } from '~/lib/config'
import { normalizeRequestPathname } from '~/lib/error-dialect'
import { m365EndpointSchema } from '~/lib/m365-endpoints'
import { isLoopbackAddress, isLoopbackHostname, resolveRequestPeer } from '~/lib/peer'
import { activateBuiltInMicrosoftProviderDefaults, isMicrosoftTenantIdentity } from '~/lib/provider-config'
import { RECENT_REQUEST_LIMIT } from '~/observability/request-store'
import { configStore } from '~/state'
import { DASHBOARD_UI_ASSET_PATHS, DASHBOARD_UI_INDEX_PATH, loadEmbeddedUi } from './embedded-ui'

import {
  dashboardQuotaCache,
  getDashboardAccount,
  getDashboardBehavior,
  getDashboardModelCatalog,
  getDashboardOverview,
  getDashboardRequests,
} from './handler'

import { getM365DashboardEndpoint, getM365DashboardState, probeM365Readiness } from './m365'
import { dashboardMetadataRefresher } from './metadata-refresh'

const DASHBOARD_CSP = [
  'default-src \'none\'',
  'script-src \'self\'',
  'style-src \'self\'',
  'connect-src \'self\'',
  'img-src \'self\' data:',
  'base-uri \'none\'',
  'frame-ancestors \'none\'',
  'form-action \'none\'',
  'object-src \'none\'',
].join('; ')

export const DASHBOARD_ACCOUNT_QUOTA_CONCURRENCY = 4

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}

/**
 * Dashboard API routes that parse a JSON request body. A cross-site HTML form
 * or `fetch(..., { mode: 'no-cors' })` can send those bodies with a
 * "simple" content type and no preflight, so a missing `application/json`
 * type is rejected here before the handler sees it.
 *
 * Bodyless mutations (`probe`, `refresh`, the DELETE route) are absent on
 * purpose: the Dashboard UI sends them without a content type. Every mutating
 * `/dashboard/api/*` request still rejects any Content-Type it does send that
 * is not JSON, which blocks form and multipart simple-request CSRF.
 */
const DASHBOARD_JSON_BODY_PATHS: Record<string, true> = {
  '/dashboard/api/accounts': true,
  '/dashboard/api/accounts/bootstrap': true,
  '/dashboard/api/accounts/default': true,
  '/dashboard/api/behavior/model-rewrites': true,
  '/dashboard/api/m365/account': true,
  '/dashboard/api/m365/endpoint': true,
  '/dashboard/api/m365/hostname': true,
  '/dashboard/api/m365/register': true,
  '/dashboard/api/m365/sign-in': true,
}
const DASHBOARD_MUTATION_METHODS: Record<string, true> = {
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
}

const addAccountSchema = z.object({
  accountName: z.string(),
  hostname: z.string(),
  gheDomain: z.string().optional(),
}).strict()

const bootstrapAccountRoutingSchema = z.object({
  hostname: z.string(),
}).strict()

const setDefaultAccountSchema = z.object({
  accountName: z.string(),
}).strict()

const configureM365TargetSchema = z.object({
  target: z.string().min(1).optional(),
  account: z.string().nullable().optional(),
  hostname: z.string().min(1).optional(),
  endpoint: m365EndpointSchema.optional(),
}).strict()

const m365SignInSchema = z.object({
  upn: z.string().trim().min(1).optional(),
  endpoint: m365EndpointSchema.optional(),
}).strict()

const configureM365EndpointSchema = z.object({
  target: z.string().min(1).optional(),
  endpoint: m365EndpointSchema,
}).strict()

const modelRewritesSchema = z.object({
  modelRewrites: z.array(z.object({
    from: z.string().trim().min(1),
    to: z.string().trim().min(1),
  }).strict()),
}).strict()

export interface DashboardAccountManagement {
  beginAddAccount: (input: AddAccountInput) => Promise<AccountAuthenticationSession>
  bootstrapAccountRouting: (hostname: string) => Promise<void>
  configureM365Target: (
    input: { target?: string, account?: string | null, hostname?: string, endpoint?: string },
  ) => Promise<void>
  getAuthenticationSession: (id: string) => AccountAuthenticationSession | undefined
  getAccountSnapshot: () => AccountManagementSnapshot
  registerM365Target: (
    input: { target?: string, account?: string | null, hostname?: string, endpoint?: string },
  ) => Promise<void>
  removeAccount: (accountName: string) => Promise<void>
  setDefaultAccount: (accountName: string) => Promise<void>
}

interface DashboardRouteOptions {
  accountManager?: DashboardAccountManagement
  metadataRefresher?: DashboardMetadataRefreshService
  quotaCache?: DashboardQuotaCache
  serverPort?: number
  /** Test seam: a fixed UI manifest, or `null` for an unbuilt checkout. */
  ui?: EmbeddedUi | null
}

export function createDashboardRoutes(options: DashboardRouteOptions = {}) {
  const accountManager = options.accountManager
  const metadataRefresher = options.metadataRefresher ?? dashboardMetadataRefresher
  const quotaCache = options.quotaCache ?? dashboardQuotaCache
  const resolveUi = async () => options.ui === undefined ? await loadEmbeddedUi() : options.ui ?? undefined

  const app = new Elysia({ name: 'dashboard' })
    .onBeforeHandle(({ request, server }) => {
      const peer = resolveRequestPeer(request, server)
      return rejectDashboardAccess(request, peer.address, peer.live)
    })
    .get('/dashboard', async () => {
      const ui = await resolveUi()
      if (!ui)
        return dashboardUiNotBuilt()
      const index = ui[DASHBOARD_UI_INDEX_PATH]
      return assetResponse(index.content, index.contentType, { 'content-security-policy': DASHBOARD_CSP })
    })
    .get('/dashboard/api/overview', async () =>
      apiResponse(await getDashboardOverview(
        quotaCache,
        accountManager?.getAccountSnapshot(),
      )))
    .get('/dashboard/api/models', ({ query }) => {
      const target = typeof query.target === 'string' && query.target ? query.target : undefined
      const catalog = getDashboardModelCatalog(target, accountManager?.getAccountSnapshot())
      return catalog
        ? apiResponse(catalog)
        : apiError(`Unknown target ${JSON.stringify(target)}.`, 404)
    })
    .get('/dashboard/api/behavior', () =>
      apiResponse(getDashboardBehavior()))
    .put('/dashboard/api/behavior/model-rewrites', async ({ body }) => {
      const parsed = modelRewritesSchema.safeParse(body)
      if (!parsed.success)
        return apiError('Invalid model rewrite rules. Each rule requires non-empty "from" and "to" fields.', 400)
      try {
        await writeConfigField('modelRewrites', parsed.data.modelRewrites, { failOnReadError: true })
        return apiResponse({ modelRewrites: configStore.getModelRewrites() })
      }
      catch (error) {
        return apiError((error as Error).message, 500)
      }
    })
    .get('/dashboard/api/requests', () =>
      apiResponse({ capacity: RECENT_REQUEST_LIMIT, ...getDashboardRequests() }))
    .get('/dashboard/api/accounts', async () => {
      if (!accountManager)
        return accountManagementUnavailable()
      const snapshot = accountManager.getAccountSnapshot()
      return apiResponse({
        ...snapshot.routing,
        accounts: await getDashboardAccounts(snapshot.accounts, quotaCache),
      })
    })
    .get('/dashboard/api/m365', () => apiResponse(getM365DashboardState({
      manager: accountManager,
      serverPort: options.serverPort,
    })))
    .post('/dashboard/api/m365/probe', async () =>
      apiResponse(await probeM365Readiness(accountManager)))
    .post('/dashboard/api/m365/sign-in', async ({ body }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const parsed = m365SignInSchema.safeParse(body)
      if (!parsed.success)
        return apiError('Invalid M365 sign-in request.', 400)
      try {
        if (isMicrosoftTenantIdentity({ upn: parsed.data.upn }))
          activateBuiltInMicrosoftProviderDefaults()
        const account = await signInMscAccount({
          ...getM365DashboardEndpoint(accountManager, parsed.data.endpoint),
          upn: parsed.data.upn,
        })
        if (isMicrosoftTenantIdentity({
          upn: account.upn,
          account: account.homeAccountId,
          tenantId: account.tenantId,
        })) {
          activateBuiltInMicrosoftProviderDefaults()
        }
        return apiResponse({ account })
      }
      catch (error) {
        return apiError((error as Error).message, 502)
      }
    })
    .post('/dashboard/api/m365/register', async ({ body }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const parsed = configureM365TargetSchema.safeParse(body)
      if (!parsed.success)
        return apiError('Invalid M365 target payload.', 400)
      try {
        await accountManager.registerM365Target(parsed.data)
        return apiResponse(getM365DashboardState({
          manager: accountManager,
          serverPort: options.serverPort,
        }))
      }
      catch (error) {
        return accountManagementError(error)
      }
    })
    .post('/dashboard/api/m365/account', async ({ body }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const parsed = configureM365TargetSchema.safeParse(body)
      if (!parsed.success)
        return apiError('Invalid account selection payload.', 400)
      try {
        await accountManager.configureM365Target({
          target: parsed.data.target,
          account: parsed.data.account,
        })
        return apiResponse(getM365DashboardState({
          manager: accountManager,
          serverPort: options.serverPort,
        }))
      }
      catch (error) {
        return accountManagementError(error)
      }
    })
    .post('/dashboard/api/m365/hostname', async ({ body }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const parsed = configureM365TargetSchema.safeParse(body)
      if (!parsed.success || parsed.data.hostname === undefined)
        return apiError('Invalid hostname payload.', 400)
      try {
        await accountManager.configureM365Target({
          target: parsed.data.target,
          hostname: parsed.data.hostname,
        })
        return apiResponse(getM365DashboardState({
          manager: accountManager,
          serverPort: options.serverPort,
        }))
      }
      catch (error) {
        return accountManagementError(error)
      }
    })
    .post('/dashboard/api/m365/endpoint', async ({ body }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const parsed = configureM365EndpointSchema.safeParse(body)
      if (!parsed.success)
        return apiError('Invalid M365 endpoint payload. Select an HTTPS endpoint from provider-config.json.', 400)
      try {
        await accountManager.configureM365Target(parsed.data)
        return apiResponse(getM365DashboardState({
          manager: accountManager,
          serverPort: options.serverPort,
        }))
      }
      catch (error) {
        return accountManagementError(error)
      }
    })
    .post('/dashboard/api/refresh', async () => {
      if (!accountManager)
        return accountManagementUnavailable()
      const snapshot = accountManager.getAccountSnapshot()
      if (!snapshot.routing.routingEnabled)
        return accountManagementUnavailable()
      return apiResponse(await metadataRefresher.refresh(snapshot.accounts, quotaCache))
    })
    .post('/dashboard/api/accounts', async ({ body }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const parsed = addAccountSchema.safeParse(body)
      if (!parsed.success)
        return apiError('Invalid account authentication request.', 400)
      try {
        const session = await accountManager.beginAddAccount({
          ...parsed.data,
          gheDomain: parsed.data.gheDomain?.trim() || undefined,
        })
        return apiResponse({ authentication: session }, 202)
      }
      catch (error) {
        return accountManagementError(error)
      }
    })
    .post('/dashboard/api/accounts/bootstrap', async ({ body }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const parsed = bootstrapAccountRoutingSchema.safeParse(body)
      if (!parsed.success)
        return apiError('Invalid account routing bootstrap request.', 400)
      try {
        await accountManager.bootstrapAccountRouting(parsed.data.hostname)
        return apiResponse(accountManager.getAccountSnapshot().routing)
      }
      catch (error) {
        return accountManagementError(error)
      }
    })
    .get('/dashboard/api/account-auth/:id', ({ params }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const session = accountManager.getAuthenticationSession(params.id)
      return session
        ? apiResponse({ authentication: session })
        : apiError('Account authentication session was not found.', 404)
    })
    .post('/dashboard/api/accounts/default', async ({ body }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      const parsed = setDefaultAccountSchema.safeParse(body)
      if (!parsed.success)
        return apiError('Invalid default account request.', 400)
      try {
        await accountManager.setDefaultAccount(parsed.data.accountName)
        return apiResponse(accountManager.getAccountSnapshot().routing)
      }
      catch (error) {
        return accountManagementError(error)
      }
    })
    .delete('/dashboard/api/accounts/:accountName', async ({ params }) => {
      if (!accountManager)
        return accountManagementUnavailable()
      try {
        await accountManager.removeAccount(params.accountName)
        return apiResponse(accountManager.getAccountSnapshot().routing)
      }
      catch (error) {
        return accountManagementError(error)
      }
    })

  // Exact asset routes (no wildcard): typos under /dashboard/ stay 404s.
  for (const path of DASHBOARD_UI_ASSET_PATHS) {
    app.get(path, async () => {
      const ui = await resolveUi()
      if (!ui)
        return apiError('Dashboard UI is not built.', 503)
      const asset = ui[path]
      return assetResponse(asset.content, asset.contentType)
    })
  }
  return app
}

async function getDashboardAccounts(
  accounts: AccountManagementSnapshot['accounts'],
  quotaCache: DashboardQuotaCache,
) {
  const results: Array<Awaited<ReturnType<typeof getDashboardAccount>>> = []
  let nextIndex = 0
  const workerCount = Math.min(DASHBOARD_ACCOUNT_QUOTA_CONCURRENCY, accounts.length)

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < accounts.length) {
      const index = nextIndex++
      const account = accounts[index]
      if (!account)
        return
      results[index] = await getDashboardAccount(account, quotaCache)
    }
  }))

  return results
}

function rejectDashboardAccess(
  request: Request,
  peerAddress: string | undefined,
  hasLiveServer: boolean,
): Response | undefined {
  if (hasLiveServer && (!peerAddress || !isLoopbackAddress(peerAddress)))
    return dashboardAccessDenied()

  const requestUrl = new URL(request.url)
  if (!isLoopbackHostname(requestUrl.hostname)) {
    return dashboardAccessDenied()
  }

  // `same-origin` is a Dashboard fetch; `none` is the address-bar navigation
  // that loads the shell. Any other value is a cross-site page driving the
  // API, and a missing header (curl, older agents) keeps the peer/host guard.
  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')
    return dashboardAccessDenied()

  const origin = request.headers.get('origin')
  if (origin && origin !== requestUrl.origin)
    return dashboardAccessDenied()

  if (DASHBOARD_MUTATION_METHODS[request.method] === true) {
    const pathname = normalizeRequestPathname(requestUrl.pathname)
    if (pathname.startsWith('/dashboard/api/')) {
      const contentType = request.headers.get('content-type')
      if (contentType !== null && !isJsonContentType(contentType))
        return dashboardAccessDenied()
      if (DASHBOARD_JSON_BODY_PATHS[pathname] === true && contentType === null)
        return dashboardAccessDenied()
    }
  }
}

function isJsonContentType(contentType: string | null): boolean {
  return contentType?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json'
}

function dashboardAccessDenied(): Response {
  return Response.json(
    {
      error: {
        message: 'Dashboard access is restricted to the local machine.',
        type: 'invalid_request_error',
      },
    },
    { status: 403, headers: BASE_HEADERS },
  )
}

function assetResponse(
  body: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    headers: {
      ...BASE_HEADERS,
      ...extraHeaders,
      'content-type': contentType,
    },
  })
}

function dashboardUiNotBuilt(): Response {
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dashboard not built</title></head>'
    + '<body><h1>Dashboard not built</h1><p>Run <code>bun run build:ui</code> to build the Dashboard in a source checkout.</p></body></html>',
    {
      status: 503,
      headers: {
        ...BASE_HEADERS,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': DASHBOARD_CSP,
      },
    },
  )
}

function accountManagementUnavailable(): Response {
  return apiError('Account management is unavailable for this process configuration.', 409)
}

function accountManagementError(error: unknown): Response {
  return error instanceof AccountManagementError
    ? apiError(error.message, error.status)
    : apiError('Account management request failed.', 500)
}

function apiError(message: string, status: number): Response {
  return Response.json(
    { error: { message, type: 'invalid_request_error' } },
    { status, headers: BASE_HEADERS },
  )
}

function apiResponse(data: unknown, status = 200): Response {
  return Response.json(
    {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      ...(typeof data === 'object' && data !== null ? data : { data }),
    },
    { status, headers: BASE_HEADERS },
  )
}
