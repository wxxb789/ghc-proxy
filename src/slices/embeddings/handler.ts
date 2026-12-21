import type { UpstreamRecoveryRecord } from '~/clients/upstream-queue'
import type { RouteTarget } from '~/targets'
import type { EmbeddingRequest } from '~/types'

import { runDirectUpstream } from '~/pipeline/direct'
import { requireOp } from '~/targets'
import { parseEmbeddingRequest } from './schema'

function normalizeEmbeddingRequest(payload: EmbeddingRequest): EmbeddingRequest {
  return {
    ...payload,
    input: typeof payload.input === 'string' ? [payload.input] : payload.input,
  }
}

/**
 * Core handler for creating embeddings.
 *
 * `target` is an injection seam for tests; production callers omit it.
 */
export async function handleEmbeddingsCore(
  body: unknown,
  headers: Headers,
  target?: RouteTarget,
  signal?: AbortSignal,
  recovery?: UpstreamRecoveryRecord,
  onClientAbort?: () => void,
): Promise<object> {
  void headers
  const payload = parseEmbeddingRequest(body)
  const request = normalizeEmbeddingRequest(payload)
  return runDirectUpstream(
    { target, signal, recovery, onClientAbort },
    ({ target: activeTarget, callContext }) =>
      requireOp(activeTarget, 'embeddings')(request, callContext),
  )
}
