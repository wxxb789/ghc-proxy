import type { M365RequestSpec, M365TargetDeps } from './m365-shared'
import type {
  ChatCompletionsCallOptions,
  MessagesCallOptions,
  ResponsesCallOptions,
  RouteTarget,
  RouteTargetPolicy,
  TargetCallContext,
  UpstreamOps,
} from './types'
import type { CapiChatCompletionResponse } from '~/core/capi'
import type { AccountRuntime } from '~/state/account-runtime'
import type { ModelsResponse, ResponsesResult } from '~/types'

import { acquireM365Credential } from '~/clients/m365-credential'
import { setTargetAvailability } from '~/state/account-runtime'

import { m365FallbackFor } from './m365-catalog'
import { deriveSbtSessionId, prepareSbtMessages, prepareSbtOpenAI, sbtCatalog, sbtHeaders } from './m365-sbt-protocol'
import {
  createM365Metadata,
  createM365ProtocolHooks,
  ensureM365TargetReady,
  m365UnavailableError,
  resolveM365EndpointOrThrow,
  resolveM365ModelFallbacks,
} from './m365-shared'
import { UpstreamTransport } from './transport'

const M365_SBT_POLICY: RouteTargetPolicy = {
  loopbackOnly: true,
  allowProxyAdminPaths: false,
  applyCopilotNativeMessagesSanitizers: false,
  unsupportedPathMessage: 'The M365 SBT endpoint serves Anthropic Messages, OpenAI Responses creation, and Chat Completions only; use /v1/messages, /v1/responses, or /v1/chat/completions.',
}

export function createM365SbtTarget(
  runtime: AccountRuntime,
  deps: M365TargetDeps = {},
): RouteTarget {
  const transport = new UpstreamTransport(createM365ProtocolHooks(runtime, deps), deps)

  function sendOpenAI<T>(
    path: string,
    errorMessage: string,
    payload: { model: string, stream?: boolean | null },
    call: TargetCallContext & { requestContext?: { clientSessionId?: string } } | undefined,
  ) {
    const endpoint = resolveM365EndpointOrThrow(runtime)
    const { upstreamModel, body } = prepareSbtOpenAI(endpoint, payload)
    const session = deriveSbtSessionId(call?.requestContext?.clientSessionId)
    const spec: Omit<M365RequestSpec, 'method' | 'body' | 'retryable'> = {
      path,
      errorMessage,
      effectiveModel: payload.model,
      call,
      buildHeaders: token => sbtHeaders(endpoint, token, upstreamModel, session),
    }
    return transport.sendStreamable<T>(spec, body)
  }

  const ops: Pick<UpstreamOps, 'messages' | 'responses' | 'chatCompletions'> = {
    messages(payload, call?: MessagesCallOptions) {
      const endpoint = resolveM365EndpointOrThrow(runtime)
      const { upstreamModel, body } = prepareSbtMessages(endpoint, payload)
      const session = deriveSbtSessionId(
        call?.sessionSeed ?? call?.requestContext?.clientSessionId ?? payload.metadata?.user_id,
      )
      const spec: Omit<M365RequestSpec, 'method' | 'body' | 'retryable'> = {
        path: '/messages',
        errorMessage: 'Failed to create messages',
        effectiveModel: payload.model,
        call,
        buildHeaders: token => sbtHeaders(endpoint, token, upstreamModel, session, call),
        extraHeaders: call?.anthropicBetaHeader
          ? { 'anthropic-beta': call.anthropicBetaHeader }
          : undefined,
      }
      return transport.sendStreamable(spec, body)
    },

    responses(payload, call?: ResponsesCallOptions) {
      return sendOpenAI<ResponsesResult>('/responses', 'Failed to create responses', payload, call)
    },

    chatCompletions(payload, call?: ChatCompletionsCallOptions) {
      // SBT GPT deployments reject `max_tokens` ("Use 'max_completion_tokens' instead").
      const { max_tokens: maxTokens, ...rest } = payload
      const body = maxTokens == null || rest.max_completion_tokens != null
        ? rest
        : { ...rest, max_completion_tokens: maxTokens }
      return sendOpenAI<CapiChatCompletionResponse>('/chat/completions', 'Failed to create chat completions', body, call)
    },
  }

  return {
    upstream: 'm365',
    protocol: 'sbt',
    policy: M365_SBT_POLICY,
    ops,
    metadata: createM365Metadata(runtime, 'sbt'),
    async getModels(call?: TargetCallContext): Promise<ModelsResponse> {
      call?.signal?.throwIfAborted()
      const endpoint = resolveM365EndpointOrThrow(runtime)
      const credential = await acquireM365Credential(runtime, { acquireToken: deps.acquireToken })
      if (credential.status === 'unavailable')
        throw m365UnavailableError(credential.cause)
      setTargetAvailability(runtime, { status: 'ready' })
      return sbtCatalog(endpoint)
    },
    ensureReady: () => ensureM365TargetReady(runtime, deps),
    resolveModelFallbacks: knownModelIds => resolveM365ModelFallbacks(knownModelIds),
    rewriteUnadvertisedModel: (modelId, knownModelIds) => m365FallbackFor(modelId, knownModelIds),
    getQueueSnapshot: () => transport.snapshot(),
    syncQueueOptions: () => transport.syncOptions(),
  }
}
