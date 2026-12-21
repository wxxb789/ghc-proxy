/**
 * Loopback-only guard for credential-bearing endpoints (`/token`, `/usage`).
 *
 * These routes expose the live Copilot token or its usage, so a live socket
 * peer that is not loopback is refused. The Dashboard has its own, stricter
 * guard; this one only answers the question "did this request arrive over the
 * network?" and leaves `live: false` requests (in-process `app.handle` calls,
 * the Node adapter before it attaches `ip`) to the route.
 */
import type { RequestIpServer } from '~/lib/peer'

import { isNonLoopbackPeer } from '~/lib/peer'

export const LOOPBACK_ONLY_MESSAGE = 'This endpoint is reachable from the local machine only.'

export function rejectNonLoopbackPeer(
  request: Request,
  server: RequestIpServer | null | undefined,
  message = LOOPBACK_ONLY_MESSAGE,
): Response | undefined {
  if (!isNonLoopbackPeer(request, server))
    return undefined

  return Response.json(
    { error: { message, type: 'invalid_request_error' } },
    { status: 403 },
  )
}
