import type { M365RequestSpec, M365TargetDeps } from './m365-shared'
import type {
  MessagesCallOptions,
  RouteTarget,
  RouteTargetPolicy,
  TargetCallContext,
  UpstreamOps,
} from './types'
import type { AccountRuntime } from '~/state/account-runtime'
import type { ModelsResponse } from '~/types'

import { acquireM365Credential } from '~/clients/m365-credential'
import { deriveSbtSessionId, prepareSbtMessages, sbtCatalog, sbtHeaders } from '~/clients/m365-sbt'
import { m365FallbackFor } from '~/clients/m365-upstream'
import { setTargetAvailability } from '~/state/account-runtime'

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
  unsupportedPathMessage: 'The M365 SBT endpoint only serves Anthropic Messages; use /v1/messages.',
}

export function createM365SbtTarget(
  runtime: AccountRuntime,
  deps: M365TargetDeps = {},
): RouteTarget {
  const transport = new UpstreamTransport(createM365ProtocolHooks(runtime, deps), deps)

  const ops: Pick<UpstreamOps, 'messages'> = {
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
