/**
 * Terminal bookkeeping for an observed request.
 *
 * Two callers complete the same request: `onAfterResponse`, which Elysia fires
 * when the response headers go out, and the response stream's own `finally`
 * for SSE. For a stream the header-time event is only a TTFB observation, so
 * the store defers the terminal record to `completeStream`; keeping both paths
 * here is what makes the access log read the same record the Dashboard shows.
 */
import type { ObservedRequest } from './request-store'

import {
  formatElapsed,
  getOrCreateRequestCorrelation,
  getRequestStart,
  logRequest,
  shouldLogRequest,
} from '~/lib/request-logger'
import { getRequestAccountName, runtimeStore } from '~/state'

/**
 * Whether this server instance wants access lines for a request. Keyed on the
 * `Request` because several servers can share one process (tests, selfchecks)
 * and a stream's completion happens long after `onRequest` produced the value.
 */
const requestLogPreferences = new WeakMap<Request, boolean>()

export function setRequestLogEnabled(request: Request, enabled: boolean): void {
  requestLogPreferences.set(request, enabled)
}

function logCompletedRequest(
  request: Request,
  status: number,
  completed: ObservedRequest | undefined,
  callerRequestId: string | undefined,
): void {
  if (!completed || requestLogPreferences.get(request) === false || !shouldLogRequest(status))
    return

  logRequest(
    request.method,
    request.url,
    status,
    formatElapsed(getRequestStart(request)),
    { originalModel: completed.requestedModel, steps: completed.modelTransforms },
    completed.requestId,
    callerRequestId,
    getRequestAccountName(request),
  )
}

/** Complete the request at header time; stream-owned requests keep their slot. */
export function completeRequest(request: Request, status: number): void {
  const { requestId, callerRequestId } = getOrCreateRequestCorrelation(request)
  const completed = runtimeStore.requests.complete(requestId, status)
  logCompletedRequest(request, status, completed, callerRequestId)
}

/** Complete a stream-owned request once the response stream has ended. */
export function completeStreamRequest(request: Request): void {
  const { requestId, callerRequestId } = getOrCreateRequestCorrelation(request)
  const completed = runtimeStore.requests.completeStream(requestId)
  logCompletedRequest(request, completed?.status ?? 200, completed, callerRequestId)
}
