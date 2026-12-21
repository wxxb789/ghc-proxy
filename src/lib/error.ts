import type { Model } from '~/types'

import consola from 'consola'

import { modelCache } from '~/state'
import { TranslationFailure } from '~/translator/anthropic/translation-issue'
import { errorCauseChainSome, isTimeoutLikeError } from './timeout-error'

export interface HTTPErrorBody {
  error: {
    message: string
    type: string
    param?: string
    code?: string
    details?: Array<{
      path: unknown
      message: string
      code?: string
      expected?: unknown
    }>
  }
}

export interface HTTPErrorOptions {
  headers?: ConstructorParameters<typeof Headers>[0]
}

export class HTTPError extends Error {
  readonly status: number
  readonly body: HTTPErrorBody
  readonly headers: Headers

  constructor(status: number, body: HTTPErrorBody, options: HTTPErrorOptions = {}) {
    super(body.error.message)
    this.name = 'HTTPError'
    this.status = status
    this.body = body
    this.headers = new Headers(options.headers)
  }

  /**
   * The envelope for this failure. Called by `toErrorResponse` in
   * `src/server.ts`, which owns serialization at the HTTP boundary. Elysia's
   * own `toResponse()` handling is not relied on — it differs between the Bun
   * and Node adapters. See `docs/design/error-handling.md`.
   */
  toResponse() {
    return Response.json(this.body, { status: this.status, headers: this.headers })
  }
}

const TRANSIENT_UPSTREAM_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529])

export type CapacityCooldownScope = 'account' | 'model' | 'request'

/**
 * Upstream statuses worth retrying: request-scoped faults (timeouts, gateway
 * errors) plus capacity limits. Shared by `UpstreamRequestQueue` and the
 * Copilot token refresh so both agree on what "transient" means.
 */
export function isTransientUpstreamStatus(status: number): boolean {
  return TRANSIENT_UPSTREAM_STATUSES.has(status)
}

export function resolveCapacityCooldownScope(
  status: number,
  effectiveModel?: string,
): CapacityCooldownScope | undefined {
  if (status === 429)
    return 'account'
  if (status === 529)
    return effectiveModel ? 'model' : 'request'
  return undefined
}

export type ConnectionEstablishmentClass = 'dns' | 'connection-refused'

const CONNECTION_ESTABLISHMENT_CODES: Record<string, ConnectionEstablishmentClass> = {
  ENOTFOUND: 'dns',
  EAI_AGAIN: 'dns',
  ECONNREFUSED: 'connection-refused',
  ConnectionRefused: 'connection-refused',
}

export function isRetryableConnectionEstablishmentError(
  error: unknown,
): ConnectionEstablishmentClass | undefined {
  if (isTimeoutLikeError(error))
    return undefined

  let connectionClass: ConnectionEstablishmentClass | undefined
  try {
    errorCauseChainSome(error, (candidate) => {
      if (typeof candidate.code !== 'string')
        return false
      connectionClass = CONNECTION_ESTABLISHMENT_CODES[candidate.code]
      return connectionClass !== undefined
    })
  }
  catch {
    return undefined
  }
  return connectionClass
}

/**
 * Reject a request locally with a 400.
 *
 * Logs on the way out. `onError` in `src/server.ts` only records the failure
 * for observability; nothing there logs a human-readable line for a rejected
 * request, so without this one a locally rejected request is indistinguishable
 * in the logs from one that reached upstream and came back fine, leaving only
 * the access-log status to go on.
 */
export function throwInvalidRequestError(
  message: string,
  param: string,
  code?: string,
): never {
  consola.warn('Rejected request', { param, code, message })
  throw new HTTPError(400, {
    error: {
      message,
      type: 'invalid_request_error',
      param,
      ...(code ? { code } : {}),
    },
  })
}

function fromTranslationFailure(failure: { message: string, status: number, kind?: string }): HTTPError {
  consola.warn('Translation failed', { kind: failure.kind, status: failure.status, message: failure.message })
  return new HTTPError(failure.status, {
    error: {
      message: failure.message,
      type: 'translation_error',
      ...(failure.kind ? { code: failure.kind } : {}),
    },
  })
}

export function resolveModelOrThrow(modelId: string): Model {
  const model = modelCache.findById(modelId)
  if (!model) {
    throwInvalidRequestError('The selected model could not be resolved.', 'model')
  }
  return model
}

export function withTranslationErrors<T>(fn: () => T): T {
  try {
    return fn()
  }
  catch (error) {
    if (error instanceof TranslationFailure) {
      throw fromTranslationFailure(error)
    }
    throw error
  }
}

function previewBody(text: string, maxLength = 500): string {
  return text.length > maxLength
    ? `${text.slice(0, maxLength)}…`
    : text
}

function isStructuredErrorPayload(
  value: unknown,
): value is { error: Record<string, unknown> } {
  return typeof value === 'object'
    && value !== null
    && 'error' in value
    && typeof value.error === 'object'
    && value.error !== null
}

export function upstreamErrorType(status: number): string {
  if (status === 429)
    return 'rate_limit_error'
  // Anthropic clients classify 529 as overloaded_error; leaking a non-standard
  // type here would break error handling at the proxy boundary.
  if (status === 529)
    return 'overloaded_error'
  return 'upstream_error'
}

function createFallbackUpstreamError(
  message: string,
  response: Response,
  rawText: string,
): HTTPErrorBody {
  const upstreamMessage = rawText.trim()
  return {
    error: {
      message: upstreamMessage || message,
      type: upstreamErrorType(response.status),
    },
  }
}

function getDiagnosticHeaders(response: Response): Record<string, string> | undefined {
  const headerNames = [
    'retry-after',
    'retry-after-ms',
    'x-ms-throttle-scope',
    'x-ratelimit-limit',
    'x-ratelimit-remaining',
    'x-ratelimit-reset',
    'x-github-request-id',
    'x-request-id',
    'request-id',
  ]
  const headers: Record<string, string> = {}
  for (const name of headerNames) {
    const value = response.headers.get(name)
    if (value) {
      headers[name] = value
    }
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

export async function throwUpstreamError(message: string, response: Response, rawText?: string): Promise<never> {
  // The beta retry probe used to replay a synthetic response with no URL.
  const url = rawText === undefined ? response.url : ''
  if (rawText === undefined) {
    try {
      rawText = await response.text()
    }
    catch (error) {
      rawText = ''
      consola.debug('Upstream error body could not be read', {
        status: response.status,
        url,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  let body: HTTPErrorBody
  if (!rawText) {
    body = createFallbackUpstreamError(message, response, rawText)
  }
  else {
    try {
      const json = JSON.parse(rawText)
      body = isStructuredErrorPayload(json)
        ? json as HTTPErrorBody
        : createFallbackUpstreamError(message, response, rawText)
    }
    catch (error) {
      consola.debug('Upstream error body is not valid JSON', {
        status: response.status,
        url,
        error: error instanceof Error ? error.message : String(error),
        rawBody: previewBody(rawText),
      })
      body = createFallbackUpstreamError(message, response, rawText)
    }
  }
  consola.error('Upstream error:', {
    status: response.status,
    statusText: response.statusText,
    url,
    body,
    rawBody: rawText ? previewBody(rawText) : '<empty>',
    headers: getDiagnosticHeaders(response),
  })
  const retryAfter = response.headers.get('retry-after')
  const retryAfterMs = response.headers.get('retry-after-ms')
  const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id')
  const errorHeaders: Record<string, string> = {}
  if (retryAfter)
    errorHeaders['retry-after'] = retryAfter
  if (retryAfterMs)
    errorHeaders['retry-after-ms'] = retryAfterMs
  if (requestId)
    errorHeaders['x-request-id'] = requestId
  throw new HTTPError(
    response.status,
    body,
    Object.keys(errorHeaders).length > 0 ? { headers: errorHeaders } : undefined,
  )
}
