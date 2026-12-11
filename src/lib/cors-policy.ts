/**
 * Cross-origin policy for the proxy's public API.
 *
 * The proxy has no cookie or session auth: a page that can *read* a response
 * is the whole threat model. `@elysiajs/cors` defaults reflect any `Origin`
 * with `Access-Control-Allow-Credentials: true` and answer every `OPTIONS`
 * with `204`, including on Dashboard paths it cannot guard, so this module
 * replaces it:
 *
 * - Only loopback origins (`localhost`, `*.localhost`, loopback IPs) receive
 *   `Access-Control-Allow-Origin`; any other origin gets no CORS grant.
 * - Credentials are never advertised. Nothing in the proxy authenticates with
 *   cookies, so the flag can only widen cross-origin access.
 * - `/dashboard*`, `/token`, and `/usage` are outside the policy entirely: no
 *   CORS headers, and preflights fall through to route matching (a refusal)
 *   instead of being answered here. `/token` and `/usage` are loopback-only at
 *   the route, and the Dashboard has its own guard.
 */
import { Elysia } from 'elysia'

import { normalizeRequestPathname } from '~/lib/error-dialect'
import { isLoopbackHostname } from '~/lib/peer'

const CORS_PROTECTED_PATHS: Record<string, true> = {
  '/dashboard': true,
  '/token': true,
  '/usage': true,
}
const PREFLIGHT_MAX_AGE_SECONDS = 600
const FALLBACK_ALLOW_METHODS = 'GET, POST, DELETE, OPTIONS'
const FALLBACK_ALLOW_HEADERS = 'content-type, authorization, anthropic-version, x-api-key'

export function isCorsProtectedPath(pathname: string): boolean {
  const normalized = normalizeRequestPathname(pathname)
  return CORS_PROTECTED_PATHS[normalized] === true || normalized.startsWith('/dashboard/')
}

/** The origin itself when it is loopback, so headers never name a foreign site. */
export function allowedCorsOrigin(origin: string | undefined): string | undefined {
  if (!origin || origin === 'null')
    return undefined

  try {
    const { hostname } = new URL(origin)
    return hostname && isLoopbackHostname(hostname) ? origin : undefined
  }
  catch {
    return undefined
  }
}

export function createCorsPolicy() {
  return new Elysia({ name: 'cors-policy' })
    .onRequest(({ request, set }) => {
      const pathname = new URL(request.url).pathname
      if (isCorsProtectedPath(pathname))
        return

      const origin = allowedCorsOrigin(request.headers.get('origin') ?? undefined)
      set.headers.vary = 'Origin'
      if (origin)
        set.headers['access-control-allow-origin'] = origin

      if (request.method !== 'OPTIONS')
        return

      return new Response(null, {
        status: 204,
        headers: {
          ...(origin ? { 'access-control-allow-origin': origin } : {}),
          'access-control-allow-methods': request.headers.get('access-control-request-method') ?? FALLBACK_ALLOW_METHODS,
          'access-control-allow-headers': request.headers.get('access-control-request-headers') ?? FALLBACK_ALLOW_HEADERS,
          'access-control-max-age': String(PREFLIGHT_MAX_AGE_SECONDS),
          'vary': 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
        },
      })
    })
}
