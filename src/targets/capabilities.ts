import type { RouteTarget, UpstreamCapability, UpstreamOps } from './types'

import { HTTPError } from '~/lib/error'

export function requireOp<K extends UpstreamCapability>(
  target: RouteTarget,
  capability: K,
): UpstreamOps[K] {
  const op = target.ops[capability]
  if (!op) {
    throw new HTTPError(400, {
      error: {
        message: target.policy.unsupportedPathMessage,
        type: 'invalid_request_error',
      },
    })
  }
  return op
}
