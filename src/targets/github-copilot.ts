import type {
  ResponseDirective,
  TransportAttempt,
  TransportRequestSpec,
  UpstreamTransportDeps,
} from './transport'
import type {
  ChatCompletionsCallOptions,
  MessagesCallOptions,
  ResourceCallOptions,
  ResponsesCallOptions,
  RouteTarget,
  RouteTargetPolicy,
  SystemOneCallOptions,
  TargetCallContext,
  UpstreamOps,
} from './types'
import type { CopilotHeaderOptions } from '~/clients/api-config'
import type { ClientConfig } from '~/clients/types'
import type {
  CapiChatCompletionResponse,
  CapiChatCompletionsPayload,
} from '~/core/capi'
import type { AccountRuntime } from '~/state/account-runtime'
import type {
  EmbeddingResponse,
  ImageResponse,
  ModelsResponse,
  ResponseDeletionResult,
  ResponseInputItemsListParams,
  ResponseInputItemsListResult,
  ResponseInputTokensResult,
  ResponseRetrieveParams,
  ResponsesResult,
} from '~/types'

import { copilotBaseUrl, copilotHeaders, MODELS_API_VERSION } from '~/clients/api-config'
import { refreshCopilotTokenOnDemand } from '~/clients/copilot-token'
import { buildGitHubUrls } from '~/clients/ghe-domain'
import { getModelFallbackConfig } from '~/lib/model-resolver'

import { UpstreamTransport, waitForRefresh } from './transport'

const GITHUB_POLICY: RouteTargetPolicy = {
  loopbackOnly: false,
  allowProxyAdminPaths: true,
  applyCopilotNativeMessagesSanitizers: true,
  unsupportedPathMessage: 'This route target does not support the requested endpoint.',
}

interface GitHubRequestSpec extends TransportRequestSpec {
  readonly headerOptions?: CopilotHeaderOptions
}

export interface GitHubCopilotTargetDeps extends UpstreamTransportDeps {
  readonly refreshToken?: typeof refreshCopilotTokenOnDemand
}

function toIso(timestamp: number | undefined): string | undefined {
  return timestamp === undefined ? undefined : new Date(timestamp).toISOString()
}

function buildResponsesUrl(responseId?: string, params?: ResponseRetrieveParams): string {
  const base = responseId
    ? `/responses/${encodeURIComponent(responseId)}`
    : '/responses'

  const searchParams = new URLSearchParams()
  if (params?.include?.length) {
    for (const include of params.include)
      searchParams.append('include', include)
  }
  if (typeof params?.starting_after === 'number')
    searchParams.set('starting_after', String(params.starting_after))
  if (typeof params?.include_obfuscation === 'boolean')
    searchParams.set('include_obfuscation', String(params.include_obfuscation))
  if (typeof params?.stream === 'boolean')
    searchParams.set('stream', String(params.stream))

  const query = searchParams.toString()
  return query ? `${base}?${query}` : base
}

function buildResponseInputItemsUrl(
  responseId: string,
  params?: ResponseInputItemsListParams,
): string {
  const base = `/responses/${encodeURIComponent(responseId)}/input_items`
  const searchParams = new URLSearchParams()

  if (params?.include?.length) {
    for (const include of params.include)
      searchParams.append('include', include)
  }
  if (typeof params?.after === 'string')
    searchParams.set('after', params.after)
  if (typeof params?.limit === 'number')
    searchParams.set('limit', String(params.limit))
  if (typeof params?.order === 'string')
    searchParams.set('order', params.order)

  const query = searchParams.toString()
  return query ? `${base}?${query}` : base
}

function buildGitHubClientConfig(runtime: AccountRuntime): ClientConfig {
  const { baseUrl, apiBaseUrl } = buildGitHubUrls(runtime.auth.gheDomain)
  return {
    accountType: runtime.auth.accountType,
    upstream: 'github',
    vsCodeVersion: runtime.models.getVSCodeVersion(),
    copilotApiBase: runtime.auth.copilotApiBase,
    githubBaseUrl: baseUrl,
    githubApiBaseUrl: apiBaseUrl,
  }
}

export function createGitHubCopilotTarget(
  runtime: AccountRuntime,
  deps: GitHubCopilotTargetDeps = {},
): RouteTarget {
  const refreshToken = deps.refreshToken ?? refreshCopilotTokenOnDemand

  const transport = new UpstreamTransport(
    {
      async prepareRequest(spec: GitHubRequestSpec) {
        if (!runtime.auth.copilotToken)
          throw new Error('Copilot token not found')
        const config = buildGitHubClientConfig(runtime)
        if (
          runtime.auth.copilotTokenExpiresAt !== undefined
          && runtime.auth.copilotTokenExpiresAt <= Date.now()
        ) {
          // An expired token guarantees a 401; refresh before dispatch.
          await waitForRefresh(refreshToken(runtime.auth, config), spec.call?.signal)
          if (runtime.auth.copilotApiBase)
            config.copilotApiBase = runtime.auth.copilotApiBase
        }
        return {
          url: `${copilotBaseUrl(config)}${spec.path}`,
          headers: copilotHeaders(runtime.auth, config, spec.headerOptions),
        }
      },
      async onErrorResponse(
        response: Response,
        spec: TransportRequestSpec,
        attempt: TransportAttempt,
        _authTokenUsed: string | undefined,
        releaseSlot: () => void,
      ): Promise<ResponseDirective> {
        if (response.status !== 401 || attempt.retriedAuth || spec.call?.signal?.aborted)
          return { kind: 'fail' }

        // The upstream exchange already ended, so free the slot before a shared
        // refresh that can retry for 75s; the caller's abort must not wait on it.
        releaseSlot()
        let refreshed: boolean
        try {
          refreshed = await waitForRefresh(
            refreshToken(runtime.auth, buildGitHubClientConfig(runtime)),
            spec.call?.signal,
          )
        }
        catch (error) {
          await response.body?.cancel().catch(() => {})
          throw error
        }

        if (!refreshed)
          return { kind: 'fail' }

        await response.body?.cancel().catch(() => {})
        return {
          kind: 'retry',
          nextAttempt: { ...attempt, retriedAuth: true },
        }
      },
    },
    deps,
  )

  const sendJson = <T>(spec: GitHubRequestSpec) => transport.sendJson<T>(spec)
  const sendStreamable = <T>(
    spec: Omit<GitHubRequestSpec, 'method' | 'body' | 'retryable'>,
    payload: { stream?: boolean | null, model?: unknown } | FormData,
  ) => transport.sendStreamable<T>(spec, payload)

  const ops: Required<UpstreamOps> = {
    messages(payload, call?: MessagesCallOptions) {
      return sendStreamable(
        {
          path: '/v1/messages',
          errorMessage: 'Failed to create messages',
          call,
          extraHeaders: call?.anthropicBetaHeader
            ? { 'anthropic-beta': call.anthropicBetaHeader }
            : undefined,
          headerOptions: {
            initiator: 'agent',
            requestContext: call?.requestContext,
          },
        },
        payload,
      )
    },

    responses(payload, call?: ResponsesCallOptions) {
      return sendStreamable<ResponsesResult>(
        {
          path: '/responses',
          errorMessage: 'Failed to create responses',
          call,
          headerOptions: {
            vision: call?.vision,
            initiator: call?.initiator,
            requestContext: call?.requestContext,
          },
        },
        payload,
      )
    },

    chatCompletions(payload: CapiChatCompletionsPayload, call?: ChatCompletionsCallOptions) {
      const enableVision = payload.messages.some(
        message =>
          typeof message.content !== 'string'
          && message.content?.some(content => content.type === 'image_url'),
      )
      const initiator = call?.initiator
        ?? (payload.messages.some(message => ['assistant', 'tool'].includes(message.role))
          ? 'agent'
          : 'user')

      return sendStreamable<CapiChatCompletionResponse>(
        {
          path: '/chat/completions',
          errorMessage: 'Failed to create chat completions',
          call,
          headerOptions: {
            vision: enableVision,
            initiator,
            requestContext: call?.requestContext,
          },
        },
        payload,
      )
    },

    embeddings(payload, call?: TargetCallContext) {
      return sendJson<EmbeddingResponse>({
        method: 'POST',
        path: '/embeddings',
        body: JSON.stringify(payload),
        errorMessage: 'Failed to create embeddings',
        effectiveModel: payload.model,
        retryable: true,
        call,
      })
    },

    images: {
      generate(payload, call?: TargetCallContext) {
        return sendStreamable<ImageResponse>(
          {
            path: '/v1/images/generations',
            errorMessage: 'Failed to generate images',
            call,
            headerOptions: { initiator: 'user' },
          },
          payload,
        )
      },
      edit(payload, call?: TargetCallContext) {
        return sendStreamable<ImageResponse>(
          {
            path: '/v1/images/edits',
            errorMessage: 'Failed to edit images',
            call,
            headerOptions: { initiator: 'user' },
          },
          payload,
        )
      },
    },

    decisions(payload, call?: TargetCallContext) {
      return sendJson<unknown>({
        method: 'POST',
        path: '/v1/decisions',
        body: JSON.stringify(payload),
        errorMessage: 'Failed to create decisions response',
        effectiveModel: payload.model,
        retryable: 'capacity',
        call,
      })
    },

    systemOne(payload, call?: SystemOneCallOptions) {
      return sendJson<unknown>({
        method: 'POST',
        path: '/v1/systemone',
        body: JSON.stringify(payload),
        errorMessage: 'Failed to create System One response',
        effectiveModel: payload.model,
        retryable: 'capacity',
        errorMapper: call?.errorMapper,
        call,
      })
    },

    responseResources: {
      retrieve(responseId, params, call?: ResourceCallOptions) {
        return sendJson<ResponsesResult | Record<string, unknown>>({
          path: buildResponsesUrl(responseId, params),
          errorMessage: 'Failed to get response',
          headerOptions: { requestContext: call?.requestContext },
          retryable: true,
          call,
        })
      },
      listInputItems(responseId, params, call?: ResourceCallOptions) {
        return sendJson<ResponseInputItemsListResult | Record<string, unknown>>({
          path: buildResponseInputItemsUrl(responseId, params),
          errorMessage: 'Failed to get response input items',
          headerOptions: { requestContext: call?.requestContext },
          retryable: true,
          call,
        })
      },
      createInputTokens(payload, call?: ResourceCallOptions) {
        return sendJson<ResponseInputTokensResult | Record<string, unknown>>({
          method: 'POST',
          path: '/responses/input_tokens',
          body: JSON.stringify(payload),
          errorMessage: 'Failed to create response input tokens',
          headerOptions: { requestContext: call?.requestContext },
          retryable: true,
          call,
        })
      },
      delete(responseId, call?: ResourceCallOptions) {
        return sendJson<ResponseDeletionResult | Record<string, unknown>>({
          method: 'DELETE',
          path: buildResponsesUrl(responseId),
          errorMessage: 'Failed to delete response',
          headerOptions: { requestContext: call?.requestContext },
          call,
        })
      },
    },
  }

  return {
    upstream: 'github',
    policy: GITHUB_POLICY,
    ops,
    metadata: {
      supportsQuota: true,
      supportsGitHubIdentity: true,
      summary() {
        return {
          upstream: 'github',
          identity: runtime.auth.githubLogin,
          tenant: runtime.auth.gheDomain ?? 'github.com',
          endpointUrl: copilotBaseUrl(buildGitHubClientConfig(runtime)),
        }
      },
      health(modelsLoaded) {
        const githubConfigured = Boolean(runtime.auth.githubToken)
        const copilotConfigured = Boolean(runtime.auth.copilotToken)
        const copilotExpired = runtime.auth.copilotTokenExpiresAt !== undefined
          && runtime.auth.copilotTokenExpiresAt <= Date.now()
        const copilotHealthy = copilotConfigured
          && modelsLoaded
          && !copilotExpired
          && runtime.auth.copilotTokenLastRefreshSucceeded !== false
        return {
          status: copilotHealthy ? 'ok' : 'degraded',
          github: {
            status: githubConfigured
              ? runtime.auth.githubValidatedAt ? 'ok' : 'unknown'
              : 'missing',
            login: runtime.auth.githubLogin,
            lastValidatedAt: toIso(runtime.auth.githubValidatedAt),
            accountType: runtime.auth.accountType,
          },
          copilot: {
            status: copilotConfigured
              ? copilotHealthy ? 'ok' : 'degraded'
              : 'missing',
            modelsLoaded,
            expiresAt: toIso(runtime.auth.copilotTokenExpiresAt),
            lastRefreshAt: toIso(runtime.auth.copilotTokenLastRefreshAt),
            lastRefreshSucceeded: runtime.auth.copilotTokenLastRefreshSucceeded,
          },
        }
      },
    },
    getModels(call?: TargetCallContext) {
      return sendJson<ModelsResponse>({
        path: '/models',
        errorMessage: 'Failed to get models',
        retryable: true,
        headerOptions: { apiVersion: MODELS_API_VERSION },
        call,
      })
    },
    ensureReady: async () => ({ status: 'ready' }),
    resolveModelFallbacks(_knownModelIds, knownModelIdSet) {
      return getModelFallbackConfig(knownModelIdSet)
    },
    rewriteUnadvertisedModel: () => undefined,
    getQueueSnapshot: () => transport.snapshot(),
    syncQueueOptions: () => transport.syncOptions(),
  }
}
