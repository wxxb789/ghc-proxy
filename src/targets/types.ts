import type { ServerSentEventMessage } from 'fetch-event-stream'
import type { SbtHeaderOptions } from '~/clients/m365-sbt'
import type { UpstreamKind } from '~/clients/types'
import type {
  UpstreamRecoveryRecord,
  UpstreamRequestQueueSnapshot,
} from '~/clients/upstream-queue'
import type {
  CapiChatCompletionResponse,
  CapiChatCompletionsPayload,
  CapiRequestContext,
} from '~/core/capi'
import type { HTTPError } from '~/lib/error'
import type { ModelFallbackConfig } from '~/lib/model-resolver'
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
import type { AnthropicMessagesPayload } from '~/types/anthropic'

export type UpstreamErrorMapper = (message: string, response: Response) => Promise<HTTPError>

/** Per-request execution context passed per call, never stored on RouteTarget. */
export interface TargetCallContext {
  readonly signal?: AbortSignal
  readonly recovery?: UpstreamRecoveryRecord
  readonly offerLocalModelCooldown?: boolean | ((effectiveModel: string) => boolean)
  readonly fallbackAttempt?: boolean
}

export type StreamableResult<TJson> = TJson | AsyncGenerator<ServerSentEventMessage, void, unknown>

export interface MessagesCallOptions extends TargetCallContext, SbtHeaderOptions {
  readonly anthropicBetaHeader?: string
  readonly requestContext?: Partial<CapiRequestContext>
  readonly sessionSeed?: string
}

export interface ResponsesCallOptions extends TargetCallContext {
  readonly initiator?: 'user' | 'agent'
  readonly vision?: boolean
  readonly requestContext?: Partial<CapiRequestContext>
}

export interface ChatCompletionsCallOptions extends TargetCallContext {
  readonly initiator?: 'user' | 'agent'
  readonly requestContext?: CapiRequestContext
}

export interface SystemOneCallOptions extends TargetCallContext {
  readonly errorMapper?: UpstreamErrorMapper
}

export interface ResourceCallOptions extends TargetCallContext {
  readonly requestContext?: Partial<CapiRequestContext>
}

/**
 * Capability-keyed upstream operations.
 * Presence of a key is the single source of truth for both entry admission and
 * request dispatch, preventing gate/dispatch drift.
 */
export interface UpstreamOps {
  readonly messages: (
    payload: AnthropicMessagesPayload,
    call?: MessagesCallOptions,
  ) => Promise<StreamableResult<unknown>>

  readonly responses: (
    payload: ResponsesPayload,
    call?: ResponsesCallOptions,
  ) => Promise<StreamableResult<ResponsesResult>>

  readonly chatCompletions: (
    payload: CapiChatCompletionsPayload,
    call?: ChatCompletionsCallOptions,
  ) => Promise<StreamableResult<CapiChatCompletionResponse>>

  readonly embeddings: (
    payload: EmbeddingRequest,
    call?: TargetCallContext,
  ) => Promise<EmbeddingResponse>

  readonly images: {
    readonly generate: (
      payload: ImageGenerationRequest,
      call?: TargetCallContext,
    ) => Promise<StreamableResult<ImageResponse>>
    readonly edit: (
      payload: ImageEditRequest,
      call?: TargetCallContext,
    ) => Promise<StreamableResult<ImageResponse>>
  }

  readonly decisions: (
    payload: DecisionsRequest,
    call?: TargetCallContext,
  ) => Promise<unknown>

  readonly systemOne: (
    payload: SystemOneRequest,
    call?: SystemOneCallOptions,
  ) => Promise<unknown>

  readonly responseResources: {
    readonly retrieve: (
      responseId: string,
      params?: ResponseRetrieveParams,
      call?: ResourceCallOptions,
    ) => Promise<ResponsesResult | Record<string, unknown>>
    readonly listInputItems: (
      responseId: string,
      params?: ResponseInputItemsListParams,
      call?: ResourceCallOptions,
    ) => Promise<ResponseInputItemsListResult | Record<string, unknown>>
    readonly createInputTokens: (
      payload: ResponsesInputTokensPayload,
      call?: ResourceCallOptions,
    ) => Promise<ResponseInputTokensResult | Record<string, unknown>>
    readonly delete: (
      responseId: string,
      call?: ResourceCallOptions,
    ) => Promise<ResponseDeletionResult | Record<string, unknown>>
  }
}

export type UpstreamCapability = keyof UpstreamOps

/** Narrow role faces for VSA slices and unit tests. */
export type MessagesFace = Pick<UpstreamOps, 'messages'>
export type ResponsesFace = Pick<UpstreamOps, 'responses'>
export type ChatCompletionsFace = Pick<UpstreamOps, 'chatCompletions'>
export type EmbeddingsFace = Pick<UpstreamOps, 'embeddings'>
export type ImagesFace = Pick<UpstreamOps, 'images'>
export type DecisionsFace = Pick<UpstreamOps, 'decisions' | 'systemOne'>
export type SystemOneFace = Pick<UpstreamOps, 'systemOne'>
export type ResponseResourcesFace = Pick<UpstreamOps, 'responseResources'>

export type TargetReadiness
  = | { readonly status: 'ready' }
    | { readonly status: 'unavailable', readonly cause: string }

export interface RouteTargetPolicy {
  /** True for personal M365 targets; false for GitHub Copilot. */
  readonly loopbackOnly: boolean
  /** Whether `/token` and `/usage` proxy admin routes are admitted. */
  readonly allowProxyAdminPaths: boolean
  /**
   * Whether native Messages applies Copilot's thinking & `output_config`
   * compatibility sanitizers (`true` for GitHub Copilot & M365 Loki; `false`
   * for M365 SBT, which rewrites payloads behind the seam).
   */
  readonly applyCopilotNativeMessagesSanitizers: boolean
  /** Human-readable 400 refusal text when a path's capability is absent. */
  readonly unsupportedPathMessage: string
}

export interface RouteTargetSummary {
  readonly upstream: UpstreamKind
  readonly protocol?: 'loki' | 'sbt'
  readonly identity: string | undefined
  readonly tenant: string
  readonly endpointUrl: string | undefined
}

export interface RouteTargetHealth {
  readonly status: 'ok' | 'degraded'
  readonly github: {
    readonly status: 'ok' | 'unknown' | 'missing' | 'not_applicable'
    readonly login?: string
    readonly lastValidatedAt?: string
    readonly accountType: 'individual' | 'business' | 'enterprise'
  }
  readonly copilot: {
    readonly status: 'ok' | 'degraded' | 'missing'
    readonly modelsLoaded: boolean
    readonly expiresAt?: string
    readonly lastRefreshAt?: string
    readonly lastRefreshSucceeded?: boolean
  }
}

export interface RouteTargetMetadata {
  readonly supportsQuota: boolean
  readonly supportsGitHubIdentity: boolean
  readonly summary: () => RouteTargetSummary
  readonly health: (modelsLoaded: boolean) => RouteTargetHealth
}

/**
 * Deep module interface owned by AccountRuntime (one stable instance per runtime).
 * Different accounts never share concurrency slots or cooldowns.
 */
export interface RouteTarget {
  readonly upstream: UpstreamKind
  readonly protocol?: 'loki' | 'sbt'
  readonly policy: RouteTargetPolicy
  readonly ops: Readonly<Partial<UpstreamOps>>
  readonly metadata: RouteTargetMetadata

  /** Every target exposes a model catalog (live or static). */
  getModels: (call?: TargetCallContext) => Promise<ModelsResponse>

  /**
   * Idempotent readiness & lazy recovery check invoked by `target-gates` for
   * admitted inference requests.
   */
  ensureReady: () => Promise<TargetReadiness>

  /** Target-specific model family fallbacks for unadvertised family prefixes. */
  resolveModelFallbacks: (
    knownModelIds: ReadonlyArray<string>,
    knownModelIdSet?: ReadonlySet<string>,
  ) => ModelFallbackConfig

  /** Target-specific pre-lookup mapping for an unadvertised model id, if any. */
  rewriteUnadvertisedModel: (
    modelId: string,
    knownModelIds: ReadonlyArray<string>,
  ) => string | undefined

  /** Read-only observability view of this target's private per-account queue. */
  getQueueSnapshot: () => UpstreamRequestQueueSnapshot

  /** Apply updated global queue options to this target's private queue. */
  syncQueueOptions: () => void
}

export function isNonStreamingChatResponse(
  response: StreamableResult<CapiChatCompletionResponse>,
): response is CapiChatCompletionResponse {
  return Object.hasOwn(response, 'choices')
}
