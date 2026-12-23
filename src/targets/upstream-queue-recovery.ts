import type { CapacityCooldownScope } from '~/lib/error'
import type { RecoveryEvent } from '~/lib/request-logger'

import {
  DEFAULT_UPSTREAM_QUEUE_MAX_RETRIES,
  DEFAULT_UPSTREAM_RECOVERY_BUDGET_SECONDS,
  MAX_UPSTREAM_QUEUE_RETRIES,
  MAX_UPSTREAM_RECOVERY_BUDGET_SECONDS,
  MIN_UPSTREAM_RECOVERY_BUDGET_SECONDS,
} from '~/lib/config'
import { upstreamErrorType } from '~/lib/error'
import { HTTPError } from '~/lib/http-error'
import { runtimeStore } from '~/state/runtime'

export interface UpstreamRequestQueueOptions {
  concurrency: number
  maxRetries: number
  baseDelayMs: number
  maxDelayMs: number
  maxQueueDepth: number
  recoveryBudgetMs: number
}

export interface UpstreamRequestQueueSnapshot {
  active: number
  concurrency: number
  pending: number
  maxPending: number
  accountCooldown: boolean
  modelCooldowns: number
}

export interface RecoveryCooldownState {
  scope: CapacityCooldownScope
  notBeforeMonotonicMs: number
  effectiveModel?: string
}

export interface RecoveryPublicError {
  status: number
  retryAfter?: string
}

export interface RecoveryQueueMetrics {
  activeSlots: number
  maxSlots: number
  pendingDepth: number
  maxPendingDepth: number
}

export interface UpstreamRecoveryRecord {
  requestId: string
  accountName?: string
  callerRequestId?: string
  callerSignal?: AbortSignal
  retryCount: number
  retryLimit?: number
  startedAtMonotonicMs?: number
  deadlineMonotonicMs?: number
  sourceModel?: string
  cooldown?: RecoveryCooldownState
  publicError?: RecoveryPublicError
  fallbackFetchStarted?: boolean
  onFallbackFetchStart?: () => void
  queueMetrics?: RecoveryQueueMetrics
}

export interface UpstreamRequestContext {
  method?: string
  url: string
  /**
   * Which upstream failures may be replayed for this request. Omitted = none.
   * `true` keeps the transient-status policy for effect-free calls;
   * `'capacity'` limits generation HTTP retries to 429/529. Both forms may
   * retry the measured pre-connection allowlist.
   */
  retryable?: boolean | 'capacity'
  effectiveModel?: string
  recovery?: UpstreamRecoveryRecord
  offerLocalModelCooldown?: boolean | ((effectiveModel: string) => boolean)
  fallbackAttempt?: boolean
}

export interface QueuedUpstreamResponse {
  response: Response
  release: () => void
  recovery: UpstreamRecoveryRecord
}

export const DEFAULT_UPSTREAM_QUEUE_OPTIONS: UpstreamRequestQueueOptions = {
  concurrency: 32,
  maxRetries: DEFAULT_UPSTREAM_QUEUE_MAX_RETRIES,
  baseDelayMs: 2_000,
  maxDelayMs: 60_000,
  maxQueueDepth: 1_000,
  recoveryBudgetMs: DEFAULT_UPSTREAM_RECOVERY_BUDGET_SECONDS * 1_000,
}

const RETRY_AFTER_SECONDS_RE = /^\d+(?:\.\d+)?$/
const RETRY_AFTER_HTTP_DATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/

export class TerminalUpstreamRecoveryError extends HTTPError {
  readonly recovery: UpstreamRecoveryRecord
  private fallbackClaimed = false

  constructor(source: HTTPError, recovery: UpstreamRecoveryRecord) {
    super(source.status, source.body, { headers: source.headers })
    this.name = 'TerminalUpstreamRecoveryError'
    this.recovery = recovery
  }

  claimFallback(): boolean {
    if (this.fallbackClaimed)
      return false
    this.fallbackClaimed = true
    return true
  }
}

export class LocalModelCooldownError extends TerminalUpstreamRecoveryError {
  constructor(
    recovery: UpstreamRecoveryRecord,
    retryAfter: string,
  ) {
    super(new HTTPError(529, {
      error: {
        message: 'The selected upstream model is temporarily overloaded.',
        type: 'overloaded_error',
      },
    }, { headers: { 'retry-after': retryAfter } }), recovery)
    this.name = 'LocalModelCooldownError'
  }
}

export class FallbackCooldownError extends Error {
  readonly scope: Exclude<CapacityCooldownScope, 'request'>
  readonly effectiveModel?: string

  constructor(cooldown: RecoveryCooldownState) {
    super('Fallback target is locally cooled')
    this.name = 'FallbackCooldownError'
    this.scope = cooldown.scope as Exclude<CapacityCooldownScope, 'request'>
    this.effectiveModel = cooldown.effectiveModel
  }
}

export class RecoveryBudgetError extends Error {
  override readonly cause: unknown

  constructor(cause: unknown) {
    super('Upstream recovery deadline exceeded')
    this.name = 'RecoveryBudgetError'
    this.cause = cause
  }
}

export function parseRetryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const value = headers.get('retry-after')
  if (!value)
    return undefined

  if (RETRY_AFTER_SECONDS_RE.test(value)) {
    const seconds = Number(value)
    const milliseconds = seconds * 1_000
    return Number.isFinite(milliseconds) ? Math.ceil(milliseconds) : undefined
  }

  if (!RETRY_AFTER_HTTP_DATE_RE.test(value))
    return undefined
  const retryAt = Date.parse(value)
  if (Number.isNaN(retryAt))
    return undefined
  const serverDate = headers.get('date')
  const parsedServerDate = serverDate ? Date.parse(serverDate) : Number.NaN
  const reference = Number.isNaN(parsedServerDate) ? now : parsedServerDate
  return Math.max(0, retryAt - reference)
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback
}

export function normalizeQueueOptions(
  options: Partial<UpstreamRequestQueueOptions>,
): UpstreamRequestQueueOptions {
  return {
    concurrency: Math.max(1, Math.floor(finiteOr(options.concurrency, DEFAULT_UPSTREAM_QUEUE_OPTIONS.concurrency))),
    maxRetries: Math.min(MAX_UPSTREAM_QUEUE_RETRIES, Math.max(0, Math.floor(finiteOr(options.maxRetries, DEFAULT_UPSTREAM_QUEUE_OPTIONS.maxRetries)))),
    baseDelayMs: Math.max(0, Math.floor(finiteOr(options.baseDelayMs, DEFAULT_UPSTREAM_QUEUE_OPTIONS.baseDelayMs))),
    maxDelayMs: Math.max(1, Math.floor(finiteOr(options.maxDelayMs, DEFAULT_UPSTREAM_QUEUE_OPTIONS.maxDelayMs))),
    maxQueueDepth: Math.max(1, Math.floor(finiteOr(options.maxQueueDepth, DEFAULT_UPSTREAM_QUEUE_OPTIONS.maxQueueDepth))),
    recoveryBudgetMs: Math.min(
      MAX_UPSTREAM_RECOVERY_BUDGET_SECONDS * 1_000,
      Math.max(
        MIN_UPSTREAM_RECOVERY_BUDGET_SECONDS * 1_000,
        Math.floor(finiteOr(options.recoveryBudgetMs, DEFAULT_UPSTREAM_QUEUE_OPTIONS.recoveryBudgetMs)),
      ),
    ),
  }
}

export function mergeDefinedQueueOptions(
  current: UpstreamRequestQueueOptions,
  next: Partial<UpstreamRequestQueueOptions>,
): UpstreamRequestQueueOptions {
  return {
    concurrency: next.concurrency ?? current.concurrency,
    maxRetries: next.maxRetries ?? current.maxRetries,
    baseDelayMs: next.baseDelayMs ?? current.baseDelayMs,
    maxDelayMs: next.maxDelayMs ?? current.maxDelayMs,
    maxQueueDepth: next.maxQueueDepth ?? current.maxQueueDepth,
    recoveryBudgetMs: next.recoveryBudgetMs ?? current.recoveryBudgetMs,
  }
}

export function discardResponse(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {})
  }
  catch {}
}

const USER_THROTTLE_FLOOR_MS = 300_000

function isUserThrottleResponse(response: Response): boolean {
  return response.status === 429
    && response.headers.get('x-ms-throttle-scope')?.trim().toLowerCase() === 'user'
}

export function getServerRetryDelay(response: Response, now: number): { delayMs: number, retryAfter: string, source: 'retry-after' } | undefined {
  const delayMs = parseRetryAfterMs(response.headers, now)
  if (isUserThrottleResponse(response) && (delayMs === undefined || delayMs < USER_THROTTLE_FLOOR_MS)) {
    return {
      delayMs: USER_THROTTLE_FLOOR_MS,
      retryAfter: formatRetryAfter(USER_THROTTLE_FLOOR_MS),
      source: 'retry-after',
    }
  }
  if (delayMs !== undefined)
    return { delayMs, retryAfter: response.headers.get('retry-after')!, source: 'retry-after' }
}

export function applyUserThrottleFloor(response: Response, now = Date.now()): Response {
  if (!isUserThrottleResponse(response))
    return response
  const { delayMs, retryAfter } = getServerRetryDelay(response, now)!
  return ensureRetryAfter(response, retryAfter, delayMs)
}

export function ensureRetryAfter(response: Response, retryAfter: string, delayMs: number): Response {
  const needsRequestId = !response.headers.has('x-request-id') && response.headers.has('request-id')
  const expectedMs = isUserThrottleResponse(response) ? String(delayMs) : undefined
  if (
    response.headers.get('retry-after') === retryAfter
    && (!expectedMs || response.headers.get('retry-after-ms') === expectedMs)
    && !needsRequestId
  ) {
    return response
  }
  const headers = new Headers(response.headers)
  headers.set('retry-after', retryAfter)
  if (expectedMs)
    headers.set('retry-after-ms', expectedMs)
  if (needsRequestId)
    headers.set('x-request-id', response.headers.get('request-id')!)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export function formatRetryAfter(delayMs: number): string {
  return String(Math.max(0, Math.ceil(delayMs / 1_000)))
}

export function formatNextRetryAt(timestampMs: number): string | undefined {
  const retryAt = new Date(timestampMs)
  return Number.isNaN(retryAt.getTime()) ? undefined : retryAt.toISOString()
}

export function formatRequestContext(context: UpstreamRequestContext): string {
  try {
    const url = new URL(context.url)
    return `${context.method ?? 'GET'} ${url.pathname}`
  }
  catch {
    return `${context.method ?? 'GET'} ${context.url}`
  }
}

export function abortableSleep(
  sleep: ((ms: number) => Promise<void>) | undefined,
  ms: number,
  signal?: AbortSignal,
  setTimer: typeof globalThis.setTimeout = globalThis.setTimeout,
  clearTimer: typeof globalThis.clearTimeout = globalThis.clearTimeout,
): Promise<void> {
  if (sleep && !signal)
    return sleep(ms)
  signal?.throwIfAborted()

  const { promise, resolve, reject } = Promise.withResolvers<void>()
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined
  function cleanup() {
    if (timer !== undefined)
      clearTimer(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  function onAbort() {
    cleanup()
    reject(signal?.reason)
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    if (!sleep) {
      timer = setTimer(() => {
        cleanup()
        resolve()
      }, ms)
      return promise
    }

    sleep(ms).then(
      () => {
        cleanup()
        resolve()
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  }
  catch (error) {
    cleanup()
    reject(error)
  }
  return promise
}

export function createDeadlineSignal(
  parent: AbortSignal | undefined,
  delayMs: number,
  setTimer: typeof globalThis.setTimeout,
  clearTimer: typeof globalThis.clearTimeout,
): { signal: AbortSignal, cleanup: () => void, timedOut: () => boolean } {
  const controller = new AbortController()
  let didTimeOut = false
  const timer = setTimer(() => {
    didTimeOut = true
    controller.abort(new DOMException('Recovery deadline exceeded', 'TimeoutError'))
  }, Math.max(0, delayMs))
  return {
    signal: parent
      ? AbortSignal.any([parent, controller.signal])
      : controller.signal,
    timedOut: () => didTimeOut,
    cleanup: () => clearTimer(timer),
  }
}

function localCapacityErrorMessage(status: number): string {
  switch (status) {
    case 429:
      return 'The upstream account is temporarily rate limited.'
    case 529:
      return 'The selected upstream model is temporarily overloaded.'
    case 504:
      return 'The upstream recovery budget was exhausted.'
    default:
      return `The last upstream attempt failed with status ${status}.`
  }
}

export function createRecoveryTimeoutError(): HTTPError {
  return new HTTPError(504, {
    error: {
      message: localCapacityErrorMessage(504),
      type: 'timeout_error',
    },
  })
}

export function createLocalCapacityError(recovery: UpstreamRecoveryRecord): HTTPError {
  const status = recovery.publicError?.status ?? 504
  const retryAfter = recovery.publicError?.retryAfter
    ?? (recovery.cooldown
      ? formatRetryAfter(recovery.cooldown.notBeforeMonotonicMs - (recovery.deadlineMonotonicMs ?? 0))
      : undefined)
  const errorType = status === 504 ? 'timeout_error' : upstreamErrorType(status)
  const error = new HTTPError(status, {
    error: {
      message: localCapacityErrorMessage(status),
      type: errorType,
    },
  }, retryAfter ? { headers: { 'retry-after': retryAfter } } : undefined)
  return status === 529 ? new TerminalUpstreamRecoveryError(error, recovery) : error
}

export function recordRecoveryEffect(event: RecoveryEvent): void {
  if (event.event === 'grant' && (event.queueWaitMs ?? 0) > 0) {
    runtimeStore.requests.recordEffect(event.requestId, 'recovery.queued')
    return
  }
  if (event.event === 'retry' && event.decision === 'retry') {
    runtimeStore.requests.recordEffect(event.requestId, 'recovery.retry')
    return
  }
  if (event.event === 'cooldown') {
    runtimeStore.requests.recordEffect(event.requestId, 'recovery.cooldown')
    return
  }
  if (
    event.event === 'budget'
    && (
      event.decision === 'deadline-exceeded'
      || event.decision === 'server-delay-exceeds-budget'
    )
  ) {
    runtimeStore.requests.recordEffect(event.requestId, 'recovery.budget_exhausted')
  }
}
