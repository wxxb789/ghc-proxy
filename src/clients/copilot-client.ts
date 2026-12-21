import type { CopilotHeaderOptions } from './api-config'
import type { ClientAuth, ClientConfig, ClientDeps } from './types'
import type { QueuedUpstreamResponse, UpstreamRecoveryRecord, UpstreamRequestQueue } from './upstream-queue'
import type {
  CapiChatCompletionResponse,
  CapiChatCompletionsPayload,
  CapiRequestContext,
} from '~/core/capi'
import type { AccountRuntime } from '~/state/account-runtime'
import type { AnthropicMessagesPayload } from '~/translator'
import type {
  DecisionsRequest,
  EmbeddingRequest,
  EmbeddingResponse,
  ImageEditRequest,
  ImageGenerationRequest,
  ImageResponse,
  ModelsResponse,
  ResponseDeletionResult,
  ResponseInputItemsListParams,
  ResponseInputItemsListResult,
  ResponseInputTokensResult,
  ResponseRetrieveParams,
  ResponsesInputTokensPayload,
  ResponsesPayload,
  ResponsesResult,
  SystemOneRequest,
} from '~/types'

import { events } from 'fetch-event-stream'

import { HTTPError, throwUpstreamError } from '~/lib/error'
import { resolveM365ProviderEndpoint } from '~/lib/provider-config'
import { setTargetAvailability } from '~/state/account-runtime'

import { runtimeStore } from '~/state/runtime'
import { copilotBaseUrl, copilotHeaders, MODELS_API_VERSION } from './api-config'
import { refreshCopilotTokenOnDemand } from './copilot-token'
import { acquireM365Credential, isM365CatalogAccessDenied, markM365Unavailable } from './m365-credential'
import { deriveSbtSessionId, prepareSbtMessages, sbtCatalog, sbtHeaders } from './m365-sbt'
import { m365Headers, normalizeM365Catalog } from './m365-upstream'
import { rejectMscToken } from './msc-auth'
import { TerminalUpstreamRecoveryError } from './upstream-queue'
import { applyUserThrottleFloor } from './upstream-queue-recovery'

export type UpstreamErrorMapper = (message: string, response: Response) => Promise<HTTPError>

const UNSUPPORTED_BETA_RE = /anthropic-beta feature is not supported/i

function stripUnsupportedBetaHeader(rawHeader: string, errorBody: string): string | undefined {
  const tokens = rawHeader.split(',').map(token => token.trim()).filter(Boolean)
  if (tokens.length <= 1)
    return undefined
  const lowerBody = errorBody.toLowerCase()
  const remaining = tokens.filter(token => !lowerBody.includes(token.toLowerCase()))
  if (remaining.length > 0 && remaining.length < tokens.length)
    return remaining.join(',')
  return undefined
}

interface RequestOptions {
  method?: string
  body?: string | FormData
  signal?: AbortSignal
  headerOptions?: CopilotHeaderOptions
  extraHeaders?: Record<string, string>
  buildHeaders?: (token: string) => Record<string, string>
  retryable?: boolean | 'capacity'
  effectiveModel?: string
  errorMapper?: UpstreamErrorMapper
  /** Set after a successful 401 refresh so one request refreshes at most once. */
  retriedAfterUnauthorized?: boolean
  rejectedM365Token?: string
  /** Set after stripping an unsupported anthropic-beta header so one request retries at most once. */
  retriedWithoutBeta?: boolean
}

interface FetchParams {
  url: string
  init: RequestInit
}

export class CopilotClient {
  private auth: ClientAuth
  /**
   * Set exactly when the upstream is M365, which records its credential and
   * availability on the route target it serves.
   */
  private m365Runtime: AccountRuntime | undefined
  private config: ClientConfig
  private fetchImpl: typeof fetch
  private requestQueue: UpstreamRequestQueue | undefined
  private recovery: UpstreamRecoveryRecord | undefined
  private offerLocalModelCooldown: ClientDeps['offerLocalModelCooldown']
  private fallbackAttempt: boolean

  constructor(auth: ClientAuth, config: ClientConfig, deps?: ClientDeps) {
    if (config.upstream === 'm365') {
      if (!deps?.runtime) {
        throw new Error('An M365 client requires its route target runtime')
      }
      this.m365Runtime = deps.runtime
    }
    this.auth = auth
    this.config = this.m365Runtime ? { ...config, m365Endpoint: this.m365Runtime.auth.m365Endpoint } : config
    this.fetchImpl = deps?.fetch ?? fetch
    this.requestQueue = deps?.requestQueue
    this.recovery = deps?.recovery
    this.offerLocalModelCooldown = deps?.offerLocalModelCooldown ?? false
    this.fallbackAttempt = deps?.fallbackAttempt ?? false
  }

  private requireToken(): void {
    if (!this.auth.copilotToken) {
      throw new Error('Copilot token not found')
    }
  }

  private m365Endpoint() {
    if (!this.m365Runtime)
      return undefined
    try {
      return resolveM365ProviderEndpoint(this.m365Runtime.auth.m365Endpoint)
    }
    catch (error) {
      throw m365Unavailable(markM365Unavailable(this.m365Runtime, (error as Error).message))
    }
  }

  usesSbtMessages(): boolean {
    return this.m365Endpoint()?.protocol === 'sbt'
  }

  /** Low-level fetch with token check, header injection, and error handling */
  private async request(
    path: string,
    errorMessage: string,
    options: RequestOptions = {},
  ): Promise<QueuedUpstreamResponse> {
    options.signal?.throwIfAborted()
    let headers: Record<string, string>
    let m365TokenUsed: string | undefined
    if (this.m365Runtime) {
      const endpoint = this.m365Endpoint()
      if (endpoint?.protocol === 'sbt' && path !== '/messages') {
        throw new HTTPError(400, {
          error: { message: 'The M365 SBT endpoint only serves Anthropic Messages.', type: 'invalid_request_error' },
        })
      }
      const credential = await waitForRefresh(
        acquireM365Credential(
          this.m365Runtime,
          undefined,
          options.retriedAfterUnauthorized,
          options.rejectedM365Token,
        ),
        options.signal,
      )
      if (credential.status === 'unavailable') {
        throw m365Unavailable(credential.cause)
      }
      m365TokenUsed = credential.accessToken
      headers = options.buildHeaders?.(credential.accessToken) ?? m365Headers(credential.accessToken)
    }
    else {
      this.requireToken()
      if (this.auth.copilotTokenExpiresAt !== undefined && this.auth.copilotTokenExpiresAt <= Date.now()) {
        // An expired token guarantees a 401; refresh before dispatch.
        await waitForRefresh(refreshCopilotTokenOnDemand(this.auth, this.config), options.signal)
        this.syncCopilotApiBase()
      }
      headers = copilotHeaders(this.auth, this.config, options.headerOptions)
    }

    Object.assign(headers, options.extraHeaders)

    // Fetch must generate the multipart boundary together with the body.
    if (options.body instanceof FormData)
      delete headers['content-type']

    const url = `${copilotBaseUrl(this.config)}${path}`
    const request = {
      url,
      init: {
        method: options.method,
        headers,
        body: options.body,
        signal: options.signal,
        redirect: this.m365Runtime ? 'error' as const : undefined,
      },
    }

    const queuedResponse = await this.fetchWithQueue(
      request,
      options.retryable,
      options.effectiveModel,
    )
    const response = applyUserThrottleFloor(queuedResponse.response)
    queuedResponse.response = response

    if (response.status === 401 && this.m365Runtime && !options.retriedAfterUnauthorized && !options.signal?.aborted) {
      queuedResponse.release()
      await response.body?.cancel().catch(() => {})
      return this.request(path, errorMessage, {
        ...options,
        retriedAfterUnauthorized: true,
        rejectedM365Token: m365TokenUsed,
      })
    }
    if (response.status === 401 && this.m365Runtime && options.retriedAfterUnauthorized && m365TokenUsed) {
      rejectMscToken(m365TokenUsed)
    }

    if (
      response.status === 400
      && this.m365Runtime
      && !options.retriedWithoutBeta
      && !options.signal?.aborted
      && options.extraHeaders?.['anthropic-beta']
    ) {
      const errorText = await response.text().catch(() => '')
      if (UNSUPPORTED_BETA_RE.test(errorText)) {
        queuedResponse.release()
        const nextBeta = stripUnsupportedBetaHeader(options.extraHeaders['anthropic-beta'], errorText)
        const nextExtraHeaders = { ...options.extraHeaders }
        if (nextBeta)
          nextExtraHeaders['anthropic-beta'] = nextBeta
        else
          delete nextExtraHeaders['anthropic-beta']
        if (this.recovery?.requestId)
          runtimeStore.requests.recordEffect(this.recovery.requestId, 'messages.beta_header_stripped_retry')
        return this.request(path, errorMessage, {
          ...options,
          extraHeaders: Object.keys(nextExtraHeaders).length > 0 ? nextExtraHeaders : undefined,
          retriedWithoutBeta: true,
        })
      }
      queuedResponse.response = new Response(errorText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }

    if (
      response.status === 401
      && !this.m365Runtime
      && !options.retriedAfterUnauthorized
      && !options.signal?.aborted
    ) {
      // The upstream exchange already ended, so free the slot before a shared
      // refresh that can retry for 75s; the caller's abort must not wait on it.
      queuedResponse.release()
      let refreshed: boolean
      try {
        refreshed = await waitForRefresh(
          refreshCopilotTokenOnDemand(this.auth, this.config),
          options.signal,
        )
      }
      catch (error) {
        await response.body?.cancel().catch(() => {})
        throw error
      }

      // GitHub can revoke the token before its reported expiry. Retry the
      // request once with a refreshed token; concurrent 401s share one refresh.
      if (refreshed) {
        this.syncCopilotApiBase()
        await response.body?.cancel().catch(() => {})
        return this.request(path, errorMessage, {
          ...options,
          retriedAfterUnauthorized: true,
        })
      }
    }

    const finalResponse = queuedResponse.response
    if (!finalResponse.ok) {
      try {
        if (options.errorMapper)
          throw await options.errorMapper(errorMessage, finalResponse)
        await throwUpstreamError(errorMessage, finalResponse)
      }
      catch (error) {
        if (
          error instanceof HTTPError
          && finalResponse.status === 529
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

  /**
   * A refresh can rotate `endpoints.api`; the client config was built at
   * construction, so the retry would otherwise keep the old base URL.
   */
  private syncCopilotApiBase(): void {
    if (this.auth.copilotApiBase)
      this.config.copilotApiBase = this.auth.copilotApiBase
  }

  /** Fetch and parse JSON response */
  private async requestJson<T>(
    path: string,
    errorMessage: string,
    options?: RequestOptions,
  ): Promise<T> {
    const { response, release } = await this.request(path, errorMessage, options)
    try {
      return (await response.json()) as T
    }
    finally {
      release()
    }
  }

  /** POST payload, return parsed JSON or SSE stream based on payload.stream */
  private async requestStreamable<T>(
    path: string,
    payload: { stream?: boolean | null, model?: unknown } | FormData,
    errorMessage: string,
    options?: Omit<RequestOptions, 'method' | 'body' | 'retryable'>,
  ) {
    const multipart = payload instanceof FormData
    const model = multipart ? payload.get('model') : payload.model
    const stream = multipart ? payload.get('stream') === 'true' : payload.stream === true
    const { response, release } = await this.request(path, errorMessage, {
      method: 'POST',
      body: multipart ? payload : JSON.stringify(payload),
      // Every completion endpoint routes through here, and each one bills a
      // generation. An upstream 5xx does not mean the request was refused —
      // it may have been fully processed before failing — so replaying one
      // can double-spend quota for a single client request. Only 429/529 are
      // replayed: there the upstream declined to serve. The `retryable` key is
      // excluded from `options` above so a future caller cannot widen this
      // back to the full transient set without saying so here.
      retryable: 'capacity',
      effectiveModel: typeof model === 'string' ? model : undefined,
      ...options,
    })

    if (stream) {
      return withRelease(events(response), release, options?.signal)
    }

    try {
      return (await response.json()) as T
    }
    finally {
      release()
    }
  }

  private async fetchWithQueue(
    request: FetchParams,
    retryable?: boolean | 'capacity',
    effectiveModel?: string,
  ): Promise<QueuedUpstreamResponse> {
    const fetcher = (signal?: AbortSignal) => this.fetchImpl(request.url, {
      ...request.init,
      signal: signal ?? request.init.signal,
    })
    if (this.requestQueue) {
      return this.requestQueue.dispatch(fetcher, {
        method: request.init.method,
        url: request.url,
        retryable,
        effectiveModel,
        recovery: this.recovery,
        offerLocalModelCooldown: this.offerLocalModelCooldown,
        fallbackAttempt: this.fallbackAttempt,
      }, request.init.signal ?? undefined)
    }

    const recovery = this.recovery ?? {
      requestId: crypto.randomUUID(),
      retryCount: 0,
    }
    return {
      response: await fetcher(request.init.signal ?? undefined),
      release: () => {},
      recovery,
    }
  }

  async createChatCompletions(
    payload: CapiChatCompletionsPayload,
    options?: {
      signal?: AbortSignal
      initiator?: 'user' | 'agent'
      requestContext?: CapiRequestContext
    },
  ) {
    const enableVision = payload.messages.some(
      x =>
        typeof x.content !== 'string'
        && x.content?.some(content => content.type === 'image_url'),
    )

    const initiator = options?.initiator
      ?? (payload.messages.some(msg => ['assistant', 'tool'].includes(msg.role))
        ? 'agent'
        : 'user')

    return this.requestStreamable<CapiChatCompletionResponse>(
      '/chat/completions',
      payload,
      'Failed to create chat completions',
      {
        signal: options?.signal,
        headerOptions: {
          vision: enableVision,
          initiator,
          requestContext: options?.requestContext,
        },
      },
    )
  }

  async createEmbeddings(
    payload: EmbeddingRequest,
    options?: { signal?: AbortSignal },
  ): Promise<EmbeddingResponse> {
    return this.requestJson<EmbeddingResponse>(
      '/embeddings',
      'Failed to create embeddings',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
        effectiveModel: payload.model,
        retryable: true,
      },
    )
  }

  async createSystemOne(
    payload: SystemOneRequest,
    options?: { signal?: AbortSignal, errorMapper?: UpstreamErrorMapper },
  ): Promise<unknown> {
    return this.requestJson<unknown>(
      '/v1/systemone',
      'Failed to create System One response',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
        effectiveModel: payload.model,
        retryable: 'capacity',
        errorMapper: options?.errorMapper,
      },
    )
  }

  async createImageGeneration(
    payload: ImageGenerationRequest,
    options?: { signal?: AbortSignal },
  ) {
    return this.requestStreamable<ImageResponse>(
      '/v1/images/generations',
      payload,
      'Failed to generate images',
      { signal: options?.signal, headerOptions: { initiator: 'user' } },
    )
  }

  async createImageEdit(
    payload: ImageEditRequest,
    options?: { signal?: AbortSignal },
  ) {
    return this.requestStreamable<ImageResponse>(
      '/v1/images/edits',
      payload,
      'Failed to edit images',
      { signal: options?.signal, headerOptions: { initiator: 'user' } },
    )
  }

  /**
   * Native OpenAI Decisions endpoint. Errors take the shared upstream path:
   * the gateway already answers in the public envelope with public params.
   */
  async createDecisions(
    payload: DecisionsRequest,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    return this.requestJson<unknown>(
      '/v1/decisions',
      'Failed to create decisions response',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
        effectiveModel: payload.model,
        retryable: 'capacity',
      },
    )
  }

  async getModels(options: { signal?: AbortSignal } = {}): Promise<ModelsResponse> {
    const endpoint = this.m365Endpoint()
    if (endpoint?.protocol === 'sbt') {
      options.signal?.throwIfAborted()
      if (this.m365Runtime) {
        const credential = await acquireM365Credential(this.m365Runtime)
        if (credential.status === 'unavailable')
          throw m365Unavailable(credential.cause)
        setTargetAvailability(this.m365Runtime, { status: 'ready' })
      }
      return sbtCatalog(endpoint)
    }
    try {
      const payload = await this.requestJson<unknown>(
        '/models',
        'Failed to get models',
        { retryable: true, signal: options.signal, headerOptions: { apiVersion: MODELS_API_VERSION } },
      )
      if (!this.m365Runtime)
        return payload as ModelsResponse
      const catalog = normalizeM365Catalog(payload)
      setTargetAvailability(this.m365Runtime, { status: 'ready' })
      return catalog
    }
    catch (error) {
      if (this.m365Runtime && isM365CatalogAccessDenied(error)) {
        markM365Unavailable(
          this.m365Runtime,
          `M365 model catalog access denied (${error.status}); select a work account with gateway access and a Copilot subscription.`,
        )
      }
      throw error
    }
  }

  async createResponses(
    payload: ResponsesPayload,
    options?: {
      signal?: AbortSignal
      initiator?: 'user' | 'agent'
      vision?: boolean
      requestContext?: Partial<CapiRequestContext>
    },
  ) {
    return this.requestStreamable<ResponsesResult>(
      '/responses',
      payload,
      'Failed to create responses',
      {
        signal: options?.signal,
        headerOptions: {
          vision: options?.vision,
          initiator: options?.initiator,
          requestContext: options?.requestContext,
        },
      },
    )
  }

  async getResponse(
    responseId: string,
    options?: {
      signal?: AbortSignal
      params?: ResponseRetrieveParams
      requestContext?: Partial<CapiRequestContext>
    },
  ): Promise<ResponsesResult | Record<string, unknown>> {
    return this.requestJson<ResponsesResult | Record<string, unknown>>(
      this.buildResponsesUrl(responseId, options?.params),
      'Failed to get response',
      {
        signal: options?.signal,
        headerOptions: { requestContext: options?.requestContext },
        retryable: true,
      },
    )
  }

  async getResponseInputItems(
    responseId: string,
    params?: ResponseInputItemsListParams,
    options?: {
      signal?: AbortSignal
      requestContext?: Partial<CapiRequestContext>
    },
  ): Promise<ResponseInputItemsListResult | Record<string, unknown>> {
    return this.requestJson<ResponseInputItemsListResult | Record<string, unknown>>(
      this.buildResponseInputItemsUrl(responseId, params),
      'Failed to get response input items',
      {
        signal: options?.signal,
        headerOptions: { requestContext: options?.requestContext },
        retryable: true,
      },
    )
  }

  async createResponseInputTokens(
    payload: ResponsesInputTokensPayload,
    options?: {
      signal?: AbortSignal
      requestContext?: Partial<CapiRequestContext>
    },
  ): Promise<ResponseInputTokensResult | Record<string, unknown>> {
    return this.requestJson<ResponseInputTokensResult | Record<string, unknown>>(
      '/responses/input_tokens',
      'Failed to create response input tokens',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
        headerOptions: { requestContext: options?.requestContext },
        retryable: true,
      },
    )
  }

  async deleteResponse(
    responseId: string,
    options?: {
      signal?: AbortSignal
      requestContext?: Partial<CapiRequestContext>
    },
  ): Promise<ResponseDeletionResult | Record<string, unknown>> {
    return this.requestJson<ResponseDeletionResult | Record<string, unknown>>(
      this.buildResponsesUrl(responseId),
      'Failed to delete response',
      {
        method: 'DELETE',
        signal: options?.signal,
        headerOptions: { requestContext: options?.requestContext },
      },
    )
  }

  async createMessages(
    payload: AnthropicMessagesPayload,
    anthropicBetaHeader?: string,
    options?: {
      signal?: AbortSignal
      requestContext?: Partial<CapiRequestContext>
      anthropicVersion?: string
      sessionSeed?: string
      interactionId?: string
      correlationVector?: string
    },
  ) {
    const endpoint = this.m365Endpoint()
    if (endpoint?.protocol === 'sbt') {
      const { upstreamModel, body } = prepareSbtMessages(endpoint, payload)
      const session = deriveSbtSessionId(options?.sessionSeed ?? options?.requestContext?.clientSessionId ?? payload.metadata?.user_id)
      return this.requestStreamable('/messages', body, 'Failed to create messages', {
        signal: options?.signal,
        effectiveModel: payload.model,
        buildHeaders: token => sbtHeaders(endpoint, token, upstreamModel, session, {
          anthropicVersion: options?.anthropicVersion,
          interactionId: options?.interactionId,
          correlationVector: options?.correlationVector,
        }),
        extraHeaders: anthropicBetaHeader ? { 'anthropic-beta': anthropicBetaHeader } : undefined,
      })
    }
    return this.requestStreamable(
      '/v1/messages',
      payload,
      'Failed to create messages',
      {
        signal: options?.signal,
        extraHeaders: anthropicBetaHeader
          ? { 'anthropic-beta': anthropicBetaHeader }
          : undefined,
        headerOptions: {
          initiator: 'agent',
          requestContext: options?.requestContext,
        },
      },
    )
  }

  private buildResponsesUrl(
    responseId?: string,
    params?: ResponseRetrieveParams,
  ): string {
    const base = responseId
      ? `/responses/${encodeURIComponent(responseId)}`
      : `/responses`

    const searchParams = new URLSearchParams()
    if (params?.include?.length) {
      for (const include of params.include) {
        searchParams.append('include', include)
      }
    }
    if (typeof params?.starting_after === 'number') {
      searchParams.set('starting_after', String(params.starting_after))
    }
    if (typeof params?.include_obfuscation === 'boolean') {
      searchParams.set('include_obfuscation', String(params.include_obfuscation))
    }
    if (typeof params?.stream === 'boolean') {
      searchParams.set('stream', String(params.stream))
    }

    const query = searchParams.toString()
    return query ? `${base}?${query}` : base
  }

  private buildResponseInputItemsUrl(
    responseId: string,
    params?: ResponseInputItemsListParams,
  ): string {
    const base = `/responses/${encodeURIComponent(responseId)}/input_items`
    const searchParams = new URLSearchParams()

    if (params?.include?.length) {
      for (const include of params.include) {
        searchParams.append('include', include)
      }
    }
    if (typeof params?.after === 'string') {
      searchParams.set('after', params.after)
    }
    if (typeof params?.limit === 'number') {
      searchParams.set('limit', String(params.limit))
    }
    if (typeof params?.order === 'string') {
      searchParams.set('order', params.order)
    }

    const query = searchParams.toString()
    return query ? `${base}?${query}` : base
  }
}

export function isNonStreamingResponse(
  response: Awaited<ReturnType<CopilotClient['createChatCompletions']>>,
): response is CapiChatCompletionResponse {
  return Object.hasOwn(response, 'choices')
}

function m365Unavailable(cause: string): HTTPError {
  return new HTTPError(503, {
    error: { message: `The Microsoft 365 target is unavailable: ${cause}`, type: 'invalid_request_error' },
  })
}

/** Cancel this request's wait without interrupting a shared refresh. */
async function waitForRefresh<T>(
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
    // Re-check after registering: an abort in between would not fire the listener.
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

  // The generator body above still does not run until the first `.next()`;
  // releasing from the normal function is what covers the unstarted window.
  return generate()
}
