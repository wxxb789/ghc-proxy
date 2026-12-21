/**
 * Per-target request gates.
 *
 * A hostname selects a route target; the target's own policy and `ops` table
 * decide what the request may reach. Because `ops` is also the dispatch table,
 * entry admission and execution cannot drift (e.g., M365 SBT omits
 * `ops.responses`, so `/responses` is refused here with 400).
 */
import type { UpstreamCapability } from '~/targets'

import { normalizeRequestPathname, pathRefusalResponse } from '~/lib/error-dialect'
import { isLoopbackAddress, resolveRequestPeer } from '~/lib/peer'
import { getCurrentRouteTarget } from '~/state/account-runtime'

const NON_INFERENCE_PATHS: Record<string, true> = {
  '/': true,
  '/health': true,
  '/models': true,
  '/v1/models': true,
}

const PATH_CAPABILITY: Record<string, UpstreamCapability | 'proxy-admin'> = {
  '/v1/messages': 'messages',
  '/v1/messages/count_tokens': 'messages',
  '/responses': 'responses',
  '/v1/responses': 'responses',
  '/chat/completions': 'chatCompletions',
  '/v1/chat/completions': 'chatCompletions',
  '/embeddings': 'embeddings',
  '/v1/embeddings': 'embeddings',
  '/images/generations': 'images',
  '/v1/images/generations': 'images',
  '/images/edits': 'images',
  '/v1/images/edits': 'images',
  '/decisions': 'decisions',
  '/v1/decisions': 'decisions',
  '/systemone': 'systemOne',
  '/v1/systemone': 'systemOne',
  '/token': 'proxy-admin',
  '/usage': 'proxy-admin',
}

function isNonInferencePath(pathname: string): boolean {
  return Object.hasOwn(NON_INFERENCE_PATHS, pathname)
    || pathname === '/dashboard'
    || pathname.startsWith('/dashboard/')
}

function resolvePathCapability(pathname: string): UpstreamCapability | 'proxy-admin' | undefined {
  if (Object.hasOwn(PATH_CAPABILITY, pathname))
    return PATH_CAPABILITY[pathname]
  if (pathname.startsWith('/responses/') || pathname.startsWith('/v1/responses/'))
    return 'responseResources'
  return undefined
}

interface RequestIpServer {
  requestIP: (request: Request) => { address: string } | null
}

/**
 * Returns a refusal for a request the selected route target must not serve, or
 * undefined when the request may proceed.
 */
export async function enforceTargetGates(
  request: Request,
  server: RequestIpServer | null | undefined,
): Promise<Response | undefined> {
  const target = getCurrentRouteTarget()
  const pathname = normalizeRequestPathname(new URL(request.url).pathname)

  if (target.policy.loopbackOnly) {
    const peer = resolveRequestPeer(request, server)
    if (peer.live && (!peer.address || !isLoopbackAddress(peer.address))) {
      return pathRefusalResponse(
        pathname,
        403,
        'The Microsoft 365 target is reachable from the local machine only.',
      )
    }
  }

  if (isNonInferencePath(pathname))
    return undefined

  const required = resolvePathCapability(pathname)
  if (required === 'proxy-admin' || required === undefined) {
    // Targets with restricted operation tables (e.g. M365) reject unknown paths
    // explicitly at entry; unrestricted GitHub targets fall through to 404.
    return target.policy.allowProxyAdminPaths
      ? undefined
      : pathRefusalResponse(pathname, 400, target.policy.unsupportedPathMessage)
  }

  if (!target.ops[required])
    return pathRefusalResponse(pathname, 400, target.policy.unsupportedPathMessage)

  const readiness = await target.ensureReady()
  if (readiness.status === 'ready')
    return undefined

  return pathRefusalResponse(
    pathname,
    503,
    `The Microsoft 365 target is unavailable: ${readiness.cause}`,
  )
}
