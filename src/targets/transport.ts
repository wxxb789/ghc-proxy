import type { QueueOptionsSyncState } from './queue-registry'
import type { StreamableResult, TargetCallContext, UpstreamErrorMapper } from './types'
import type {
  QueuedUpstreamResponse,
  UpstreamRequestQueue,
  UpstreamRequestQueueSnapshot,
} from './upstream-queue'

import { events } from 'fetch-event-stream'

import { HTTPError, throwUpstreamError } from '~/lib/error'
import { createTrackedAccountQueue, syncTrackedQueue } from './queue-registry'
import { TerminalUpstreamRecoveryError } from './upstream-queue'

import { applyUserThrottleFloor } from './upstream-queue-recovery'

export interface TransportRequestSpec {
  readonly method?: string
  readonly path: string
  readonly body?: string | FormData
  readonly extraHeaders?: Record<string, string>
  readonly retryable?: boolean | 'capacity'
  readonly effectiveModel?: string
  readonly errorMessage: string
  readonly errorMapper?: UpstreamErrorMapper
  readonly call?: TargetCallContext
}

export interface PreparedHttpRequest {
  readonly url: string
  readonly headers: Record<string, string>
  readonly redirect?: RequestInit['redirect']
  /** Opaque token string passed back to `onResponse` if a 401 needs rejection. */
  readonly authTokenUsed?: string
}

export interface TransportAttempt {
  readonly retriedAuth: boolean
  readonly retriedWithoutBeta: boolean
  readonly rejectedToken?: string
}

export type ResponseDirective
  = | { readonly kind: 'accept' }
    | {
      readonly kind: 'retry'
      readonly nextSpec?: TransportRequestSpec
      readonly nextAttempt: TransportAttempt
    }
    | {
      readonly kind: 'fail'
      readonly response?: Response
      readonly errorText?: string
    }

export interface TransportProtocolHooks {
  prepareRequest: (
    spec: TransportRequestSpec,
    attempt: TransportAttempt,
  ) => Promise<PreparedHttpRequest>
  onErrorResponse?: (
    response: Response,
    spec: TransportRequestSpec,
    attempt: TransportAttempt,
    authTokenUsed: string | undefined,
    releaseSlot: () => void,
  ) => Promise<ResponseDirective>
}

export interface UpstreamTransportDeps {
  readonly fetch?: typeof fetch
  readonly queue?: UpstreamRequestQueue
}

function normalizeEndpointKey(path: string): string {
  const pathname = path.split('?', 1)[0] ?? path
  const segments = pathname.split('/').filter(Boolean)
  if (segments.length === 0)
    return '/'
  if (segments[0] === 'v1' && segments.length >= 2)
    return `/${segments[0]}/${segments[1]}`
  return `/${segments[0]}`
}

/**
 * Shared upstream HTTP transport owned privately by one RouteTarget.
 *
 * Encapsulates per-account, per-endpoint concurrency queueing, capacity-only
 * retry for billed generation calls, throttle floors, SSE stream slot-release
 * safety, and terminal 529 recovery errors so no target adapter duplicates them.
 */
export class UpstreamTransport {
  private readonly fetchImpl: typeof fetch | undefined
  private readonly injectedQueue: UpstreamRequestQueue | undefined
  private readonly queues = new Map<string, { queue: UpstreamRequestQueue, syncState: QueueOptionsSyncState }>()
  private fallbackTracked: { queue: UpstreamRequestQueue, syncState: QueueOptionsSyncState } | undefined
  private readonly protocol: TransportProtocolHooks

  constructor(protocol: TransportProtocolHooks, deps: UpstreamTransportDeps = {}) {
    this.protocol = protocol
    this.fetchImpl = deps.fetch
    if (deps.queue) {
      this.injectedQueue = deps.queue
      this.fallbackTracked = undefined
    }
    else {
      this.injectedQueue = undefined
      this.fallbackTracked = createTrackedAccountQueue()
    }
  }

  private getQueueForPath(path: string): UpstreamRequestQueue {
    if (this.injectedQueue)
      return this.injectedQueue
    const key = normalizeEndpointKey(path)
    let entry = this.queues.get(key)
    if (!entry) {
      entry = this.fallbackTracked ?? createTrackedAccountQueue()
      this.fallbackTracked = undefined
      this.queues.set(key, entry)
    }
    syncTrackedQueue(entry.queue, entry.syncState)
    return entry.queue
  }

  syncOptions(): void {
    if (this.fallbackTracked)
      syncTrackedQueue(this.fallbackTracked.queue, this.fallbackTracked.syncState)
    for (const entry of this.queues.values())
      syncTrackedQueue(entry.queue, entry.syncState)
  }

  snapshot(): UpstreamRequestQueueSnapshot {
    if (this.injectedQueue)
      return this.injectedQueue.snapshot()
    this.syncOptions()
    if (this.queues.size === 0)
      return this.fallbackTracked!.queue.snapshot()
    let firstSnap: UpstreamRequestQueueSnapshot | undefined
    let active = 0
    let pending = 0
    let accountCooldown = false
    let modelCooldowns = 0
    for (const entry of this.queues.values()) {
      const snap = entry.queue.snapshot()
      firstSnap ??= snap
      active += snap.active
      pending += snap.pending
      if (snap.accountCooldown)
        accountCooldown = true
      modelCooldowns += snap.modelCooldowns
    }
    return {
      active,
      concurrency: firstSnap!.concurrency,
      pending,
      maxPending: firstSnap!.maxPending,
      accountCooldown,
      modelCooldowns,
    }
  }

  async sendJson<T>(spec: TransportRequestSpec): Promise<T> {
    const { response, release } = await this.send(spec, {
      retriedAuth: false,
      retriedWithoutBeta: false,
    })
    try {
      return (await response.json()) as T
    }
    finally {
      release()
    }
  }

  async sendStreamable<T>(
    spec: Omit<TransportRequestSpec, 'method' | 'body' | 'retryable'>,
    payload: { stream?: boolean | null, model?: unknown } | FormData,
  ): Promise<StreamableResult<T>> {
    const multipart = payload instanceof FormData
    const model = multipart ? payload.get('model') : payload.model
    const stream = multipart ? payload.get('stream') === 'true' : payload.stream === true
    const { response, release } = await this.send(
      {
        ...spec,
        method: 'POST',
        body: multipart ? payload : JSON.stringify(payload),
        // Every completion endpoint routes through here, and each one bills a
        // generation. Only 429/529 (and pre-connection errors) are replayed so
        // an upstream 5xx never double-spends quota for one client request.
        retryable: 'capacity',
        effectiveModel: spec.effectiveModel ?? (typeof model === 'string' ? model : undefined),
      },
      { retriedAuth: false, retriedWithoutBeta: false },
    )

    if (stream)
      return withRelease(events(response), release, spec.call?.signal)

    try {
      return (await response.json()) as T
    }
    finally {
      release()
    }
  }

  private async send(
    spec: TransportRequestSpec,
    attempt: TransportAttempt,
  ): Promise<QueuedUpstreamResponse> {
    this.syncOptions()
    const signal = spec.call?.signal
    signal?.throwIfAborted()

    const prepared = await this.protocol.prepareRequest(spec, attempt)
    const headers = { ...prepared.headers }
    if (spec.extraHeaders)
      Object.assign(headers, spec.extraHeaders)

    // Fetch must generate the multipart boundary together with the body.
    if (spec.body instanceof FormData)
      delete headers['content-type']

    const init: RequestInit = {
      method: spec.method,
      headers,
      body: spec.body,
      signal,
      redirect: prepared.redirect,
    }

    const queue = this.getQueueForPath(spec.path)
    const queuedResponse = await queue.dispatch(
      dispatchSignal => (this.fetchImpl ?? globalThis.fetch)(prepared.url, { ...init, signal: dispatchSignal ?? init.signal }),
      {
        method: init.method,
        url: prepared.url,
        retryable: spec.retryable,
        effectiveModel: spec.effectiveModel,
        recovery: spec.call?.recovery,
        offerLocalModelCooldown: spec.call?.offerLocalModelCooldown ?? false,
        fallbackAttempt: spec.call?.fallbackAttempt ?? false,
      },
      signal,
    )

    let response = applyUserThrottleFloor(queuedResponse.response)
    let errorText: string | undefined

    if (!response.ok && this.protocol.onErrorResponse) {
      let slotReleased = false
      const releaseOnce = () => {
        if (slotReleased)
          return
        slotReleased = true
        queuedResponse.release()
      }

      let directive: ResponseDirective
      try {
        directive = await this.protocol.onErrorResponse(response, spec, attempt, prepared.authTokenUsed, releaseOnce)
      }
      catch (error) {
        releaseOnce()
        throw error
      }
      if (directive.kind === 'retry') {
        releaseOnce()
        return this.send(directive.nextSpec ?? spec, directive.nextAttempt)
      }
      if (directive.kind === 'fail') {
        if (directive.response)
          response = directive.response
        errorText = directive.errorText
      }
    }

    if (!response.ok) {
      try {
        if (spec.errorMapper)
          throw await spec.errorMapper(spec.errorMessage, response)
        await throwUpstreamError(spec.errorMessage, response, errorText)
      }
      catch (error) {
        if (
          error instanceof HTTPError
          && response.status === 529
          && queuedResponse.recovery
        ) {
          throw new TerminalUpstreamRecoveryError(error, queuedResponse.recovery)
        }
        throw error
      }
      finally {
        queuedResponse.release()
      }
    }

    return queuedResponse
  }
}

/** Cancel this request's wait without interrupting a shared refresh. */
export async function waitForRefresh<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal)
    return pending

  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const onAbort = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    signal.throwIfAborted()
    return await Promise.race([pending, aborted.promise])
  }
  finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function withRelease<T>(
  iterable: AsyncIterable<T>,
  release: () => void,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  let released = false
  const releaseOnce = () => {
    if (released)
      return
    released = true
    signal?.removeEventListener('abort', releaseOnce)
    release()
  }

  // The generator body does not run until the first `.next()`. A client that
  // disconnects before the framework pulls a chunk would otherwise leak one
  // upstream concurrency slot until process exit.
  if (signal?.aborted)
    releaseOnce()
  else
    signal?.addEventListener('abort', releaseOnce, { once: true })

  async function* generate(): AsyncGenerator<T> {
    try {
      yield* iterable
    }
    finally {
      releaseOnce()
    }
  }

  return generate()
}
