import type { AnyElysia, Elysia } from 'elysia'
import type { DashboardAccountManagement } from './slices/dashboard/route'
import { createCorsPolicy } from '~/lib/cors-policy'
import { enforceTargetGates } from '~/lib/target-gates'
import { HTTPError } from './lib/error'
import { isMessagesPath, normalizeRequestPathname, pathRefusalResponse } from './lib/error-dialect'
import { getOrCreateRequestCorrelation, markRequestStart } from './lib/request-logger'
import { createRuntimeApp } from './lib/server-runtime'
import { isTimeoutLikeError } from './lib/timeout-error'
import { isClientAbortError } from './lib/upstream-signal'
import { completeRequest, setRequestLogEnabled } from './observability/request-completion'
import { classifyObservedEndpoint, sanitizeObservedError } from './observability/request-store'
import { createCompletionRoutes } from './slices/chat-completions/route'
import { createDashboardRoutes } from './slices/dashboard/route'
import { createDecisionRoutes } from './slices/decisions/route'
import { createEmbeddingRoutes } from './slices/embeddings/route'
import { createImageRoutes } from './slices/images/route'
import { createMessageRoutes } from './slices/messages/route'
import { createModelRoutes } from './slices/models/route'
import { createTokenRoute } from './slices/ops/token-route'
import { createUsageRoute } from './slices/ops/usage-route'
import { createResponsesRoutes } from './slices/responses/route'
import { createSystemOneRoutes } from './slices/systemone/route'
import { authStore, getRequestAccountName, modelCache, resolveRequestAccountRuntime, runtimeStore, runWithAccountRuntime } from './state'
import { VERSION } from './util/version'

// Elysia higher-order wrappers cover both the general fetch handler and Bun's
// per-path system router, keeping every public path inside the same account
// context without leaking that context back to the caller.
const accountRoutingWrapper: Parameters<Elysia['wrap']>[0] = (handle, request) => {
  return () => {
    const runtime = resolveRequestAccountRuntime(request)
    if (!runtime) {
      const { hostname, pathname } = new URL(request.url)
      const message = `No account is configured for hostname ${JSON.stringify(hostname)}.`
      return pathRefusalResponse(normalizeRequestPathname(pathname), 421, message)
    }

    return runWithAccountRuntime(runtime, () => handle(request))
  }
}

export interface ServerOptions {
  accountManager?: DashboardAccountManagement
  idleTimeout?: number
  logRequests?: boolean
  /** Port the dashboard should advertise for a target's base URL. */
  serverPort?: number
}

/**
 * Routes exposed both at the root (clients that omit `/v1`) and under `/v1`.
 * Both mounts go through this one list so the two aliases cannot drift.
 */
function useSharedApiRoutes(app: AnyElysia): AnyElysia {
  return app
    .use(createCompletionRoutes())
    .use(createDecisionRoutes())
    .use(createSystemOneRoutes())
    .use(createModelRoutes())
    .use(createEmbeddingRoutes())
    .use(createImageRoutes())
    .use(createResponsesRoutes())
}

/**
 * Smallest and largest status an error may claim for itself.
 *
 * An error that reports a 2xx/3xx — or a nonsense number — is not describing a
 * failure the client can act on, so it falls through to 500 rather than turning
 * a thrown exception into an apparent success.
 */
const MIN_ERROR_STATUS = 400
const MAX_ERROR_STATUS = 599

/**
 * The status a thrown value claims for itself, when it claims a plausible one.
 *
 * Elysia's built-in error classes (`NotFoundError`, `ParseError`,
 * `ValidationError`, `InternalServerError`) each declare `status: number` as
 * part of their public class contract, and this repo's own `TranslationFailure`
 * declares `status: 400 | 502`. Reading the property instead of mapping
 * `code` covers all of them, and covers whatever Elysia adds next.
 *
 * The read is wrapped because this runs inside the error handler: `status` may
 * be a getter and `error` may be a Proxy, either of which can throw. This
 * hardens this function only — Elysia reads `error.status` itself before any
 * `onError` hook runs (`if(!set.status||set.status<300)set.status=error?.status||500`
 * in `elysia/dist/compose.mjs`), so a hostile getter still escapes
 * `app.handle()`. Measured on the pre-fix tree as well, so that escape is
 * Elysia's, not something reading the property here introduced.
 * `isTimeoutLikeError` guards its own traversal the same way.
 */
function claimedErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null)
    return undefined

  let status: unknown
  try {
    // Both the `in` check and the read can throw: a Proxy may trap `has`, and
    // `status` may be a getter.
    if (!('status' in error))
      return undefined
    status = (error as { status: unknown }).status
  }
  catch {
    return undefined
  }

  return typeof status === 'number'
    && Number.isInteger(status)
    && status >= MIN_ERROR_STATUS
    && status <= MAX_ERROR_STATUS
    ? status
    : undefined
}

/**
 * Client-facing error `type` for a locally generated failure.
 *
 * The proxy's other error paths already classify by meaning
 * (`invalid_request_error`, `upstream_error`, `rate_limit_error`,
 * `timeout_error`), and `upstreamErrorType` in `src/lib/error.ts` states the
 * rule: a non-standard `type` at the proxy boundary breaks client error
 * handling. Honoring the thrown error's status made this branch reachable at
 * 404/400/422 rather than only 500, so it classifies too instead of labelling
 * every one of them `error`.
 */
function localErrorType(status: number): string {
  if (status === 404)
    return 'not_found_error'
  if (status >= 400 && status < 500)
    return 'invalid_request_error'
  return 'error'
}

/**
 * Elysia's `NotFoundError` carries the bare string `NOT_FOUND` as its message.
 * That is an internal token, not something a client should be shown, so an
 * unmatched route gets a sentence instead.
 */
const NOT_FOUND_MESSAGE = 'Unknown endpoint. Check the request path.'

/**
 * Map a thrown value to the response the client receives.
 *
 * Total by design: every input produces a `Response`, so no thrown error is
 * left for a framework or adapter to serialize. That ownership matters because
 * neither layer is a trustworthy serializer:
 *
 * - Elysia's composed error handler pre-calls `error.toResponse()` but then
 *   maps the raw error value anyway (`return mapResponse(context.response =
 *   error, set)` in `elysia/dist/compose.mjs`, 1.4.30).
 * - `@elysiajs/node` maps a value by checking `response instanceof Error`
 *   before `typeof response.toResponse === 'function'`.
 *
 * Together those two turned a locally rejected request into `text/plain`
 * `{ name, message }` with `body.type`, `body.param`, and headers such as
 * `Retry-After` dropped on Node, while Bun clients saw the stored envelope
 * (#92). The proxy's public error contract is not a dependency's behavior, so
 * this function — not `HTTPError.toResponse()`, which only defines the envelope
 * — is the protocol boundary.
 *
 * Errors that carry their own plausible status keep it. Flattening every
 * non-HTTPError to 500 turned an unmatched route into `500 NaNs` on an
 * OpenAI-compatible surface where an unknown path owes the client a 404, and
 * hid `TranslationFailure`'s 502 behind a generic 500.
 *
 * Exported so tests exercise this mapping rather than a copy of it.
 */
export function toErrorResponse(
  { code, error, request }: {
    code: string | number
    error: unknown
    /** The failing request, when the caller has it; selects the error dialect. */
    request?: Request
  },
): Response {
  const anthropicEnvelope = request !== undefined && requestTargetsMessages(request)

  if (error instanceof HTTPError) {
    if (!anthropicEnvelope)
      return error.toResponse()
    // A body that already carries `type` is the envelope itself; wrapping it
    // again would nest the Anthropic dialect inside a second one.
    const body = 'type' in error.body ? error.body : { type: 'error', ...error.body }
    return Response.json(
      body,
      { status: error.status, headers: error.headers },
    )
  }

  if (isTimeoutLikeError(error)) {
    return Response.json(
      withErrorDialect({
        error: {
          message: 'Upstream request timed out before a response was received.',
          type: 'timeout_error',
        },
      }, anthropicEnvelope),
      { status: 504 },
    )
  }

  const status = claimedErrorStatus(error) ?? 500
  const rawMessage = error instanceof Error ? error.message : String(error)
  const message = code === 'NOT_FOUND' ? NOT_FOUND_MESSAGE : rawMessage
  return Response.json(
    withErrorDialect({ error: { message, type: localErrorType(status) } }, anthropicEnvelope),
    { status },
  )
}

/**
 * The Anthropic wire dialect nests its payload under `type: 'error'`; every
 * other surface this proxy speaks does not. Applied centrally so a parse error
 * or a pre-route rejection answers in the same dialect as the route itself.
 */
function withErrorDialect(
  body: { error: Record<string, unknown> },
  anthropicEnvelope: boolean,
): Record<string, unknown> {
  return anthropicEnvelope ? { type: 'error', ...body } : body
}

/**
 * `request.url` is absolute on every runtime this proxy supports, but this
 * runs inside the error handler: a malformed URL must fall back to the OpenAI
 * dialect, not replace the client's error with an unhandled throw.
 */
function requestTargetsMessages(request: Request): boolean {
  try {
    return isMessagesPath(normalizeRequestPathname(new URL(request.url).pathname))
  }
  catch {
    return false
  }
}

export function createServer(options?: ServerOptions) {
  const app = useSharedApiRoutes(
    createRuntimeApp({ idleTimeout: options?.idleTimeout })
      .wrap(accountRoutingWrapper)
      // Names the class for `code`-based observability classification only
      // (`sanitizeObservedError`). The client response is built by
      // `toErrorResponse`; nothing relies on Elysia serializing the error.
      .error({ HTTP: HTTPError })
      // Observation runs before the target gates so a refused request is still
      // recorded: the gates answer 400/403/503 without reaching a route, and a
      // request that was never started cannot be completed into the history.
      // Block body, not a concise arrow: Elysia turns any non-undefined
      // `onRequest` return into the response, and a WeakMap setter returns the
      // WeakMap. `markRequestStart` is typed `: void` for the same reason.
      .onRequest(({ request }) => {
        setRequestLogEnabled(request, options?.logRequests !== false)
        // CORS preflights are answered by the policy hook without reaching a
        // route, so Elysia never fires `onAfterResponse` for them. Observing
        // one would leave an `in_flight` entry in `RequestActivityStore.active`
        // forever; a preflight is not client work to report either way.
        if (request.method === 'OPTIONS')
          return

        const endpoint = classifyObservedEndpoint(request.url)
        if (endpoint === undefined)
          return

        markRequestStart(request)
        const { requestId } = getOrCreateRequestCorrelation(request)
        runtimeStore.requests.start({
          requestId,
          accountName: getRequestAccountName(request),
          method: request.method,
          endpoint,
        })
      })
      .onRequest(async ({ request, server }) => {
        const refusal = await enforceTargetGates(request, server)
        if (refusal) {
          // Elysia returns from onRequest without calling onAfterResponse; a
          // Response's `.body` is a ReadableStream rather than an error body, so
          // pass the known `invalid_request_error` category explicitly.
          runtimeStore.requests.recordError(
            getOrCreateRequestCorrelation(request).requestId,
            sanitizeObservedError({ body: { error: { type: 'invalid_request_error' } } }, 'HTTP', refusal.status),
          )
          completeRequest(request, refusal.status)
          return refusal
        }
      })
      .use(createCorsPolicy())
      .derive(({ request }) => ({
        ...getOrCreateRequestCorrelation(request),
      }))
      .onBeforeHandle(({ body, request, responseRequestId, set }) => {
        set.headers['x-request-id'] = responseRequestId
        if (request.method !== 'POST')
          return
        const model = body && typeof body === 'object' && 'model' in body
          ? (body as Record<string, unknown>).model
          : undefined
        if (typeof model === 'string') {
          runtimeStore.requests.recordRequestedModel(
            getOrCreateRequestCorrelation(request).requestId,
            model,
          )
        }
      })
      .onAfterResponse(({ request, response, set }) => {
        const status = response instanceof Response
          ? response.status
          : typeof set.status === 'number' ? set.status : 200
        completeRequest(request, status)
      })
      .onError(({ code, error, request, set }) => {
        const response = toErrorResponse({ code, error, request })
        // Some error paths expose only set.status to onAfterResponse.
        set.status = response.status
        if (!isClientAbortError(error)) {
          runtimeStore.requests.recordError(
            getOrCreateRequestCorrelation(request).requestId,
            sanitizeObservedError(error, code, response.status),
          )
        }
        return response
      })
      .get('/', () => 'Server running')
      .get('/health', () => ({
        status: 'ok',
        copilotToken: !!authStore.copilotToken,
        modelsLoaded: !!modelCache.getModels(),
        version: VERSION,
      }))
      .use(createDashboardRoutes({
        accountManager: options?.accountManager,
        serverPort: options?.serverPort,
      })),
  )
    .use(createTokenRoute())
    .use(createUsageRoute())
    .group('/v1', v1 => useSharedApiRoutes(v1).use(createMessageRoutes()))

  return app
}
