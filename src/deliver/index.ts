import type { ExecutionResult } from '~/lib/execution-strategy'

import { getOrCreateRequestCorrelation } from '~/lib/request-logger'
import { sseAdapter } from '~/lib/sse-adapter'
import { completeStreamRequest } from '~/observability/request-completion'
import { runtimeStore } from '~/state'

export type DeliveryResult
  = | { streaming: false, data: unknown }
    | { streaming: true, stream: AsyncGenerator<unknown> }

export function deliverResult(
  request: Request,
  result: ExecutionResult,
): DeliveryResult {
  if (result.kind === 'json') {
    return { streaming: false, data: result.data }
  }
  const { requestId } = getOrCreateRequestCorrelation(request)
  runtimeStore.requests.markStreaming(requestId)
  runtimeStore.requests.markStreamOwned(requestId)
  return {
    streaming: true,
    stream: finalizeStream(sseAdapter(result.generator), createStreamFinalizer(request)),
  }
}

/**
 * One completion for the stream, whichever ends it first: the generator's
 * `finally` (normal end, thrown error, or `return()` on client abort) or the
 * request signal. An async generator that is never pulled does not run its
 * body's `finally`, so the abort listener is what guarantees the Dashboard
 * never keeps a request that the runtime dropped before the first chunk.
 */
function createStreamFinalizer(request: Request): () => void {
  let finalized = false
  const finalize = () => {
    if (finalized)
      return
    finalized = true
    request.signal.removeEventListener('abort', finalize)
    completeStreamRequest(request)
  }
  if (request.signal.aborted)
    finalize()
  else
    request.signal.addEventListener('abort', finalize, { once: true })
  return finalize
}

async function* finalizeStream<T>(
  stream: AsyncGenerator<T>,
  finalize: () => void,
): AsyncGenerator<T> {
  try {
    yield* stream
  }
  finally {
    finalize()
  }
}
