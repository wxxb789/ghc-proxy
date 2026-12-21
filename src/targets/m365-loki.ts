import type { M365TargetDeps } from './m365-shared'
import type {
  MessagesCallOptions,
  ResponsesCallOptions,
  RouteTarget,
  RouteTargetPolicy,
  TargetCallContext,
  UpstreamOps,
} from './types'
import type { AccountRuntime } from '~/state/account-runtime'
import type { ModelsResponse, ResponsesResult } from '~/types'

import { isM365CatalogAccessDenied, markM365Unavailable } from '~/clients/m365-credential'
import { m365FallbackFor, normalizeM365Catalog } from '~/clients/m365-upstream'
import { setTargetAvailability } from '~/state/account-runtime'

import {
  createM365Metadata,
  createM365ProtocolHooks,
  ensureM365TargetReady,
  resolveM365ModelFallbacks,
} from './m365-shared'
import { UpstreamTransport } from './transport'

const M365_LOKI_POLICY: RouteTargetPolicy = {
  loopbackOnly: true,
  allowProxyAdminPaths: false,
  applyCopilotNativeMessagesSanitizers: true,
  unsupportedPathMessage:
    'The Microsoft 365 target serves the Anthropic Messages endpoint and Responses creation only; use /v1/messages or /v1/responses.',
}

export function createM365LokiTarget(
  runtime: AccountRuntime,
  deps: M365TargetDeps = {},
): RouteTarget {
  const transport = new UpstreamTransport(createM365ProtocolHooks(runtime, deps), deps)

  const ops: Pick<UpstreamOps, 'messages' | 'responses'> = {
    messages(payload, call?: MessagesCallOptions) {
      return transport.sendStreamable(
        {
          path: '/v1/messages',
          errorMessage: 'Failed to create messages',
          call,
          extraHeaders: call?.anthropicBetaHeader
            ? { 'anthropic-beta': call.anthropicBetaHeader }
            : undefined,
        },
        payload,
      )
    },

    responses(payload, call?: ResponsesCallOptions) {
      return transport.sendStreamable<ResponsesResult>(
        {
          path: '/responses',
          errorMessage: 'Failed to create responses',
          call,
        },
        payload,
      )
    },
  }

  return {
    upstream: 'm365',
    protocol: 'loki',
    policy: M365_LOKI_POLICY,
    ops,
    metadata: createM365Metadata(runtime, 'loki'),
    async getModels(call?: TargetCallContext): Promise<ModelsResponse> {
      try {
        const payload = await transport.sendJson<unknown>({
          path: '/models',
          errorMessage: 'Failed to get models',
          retryable: true,
          call,
        })
        const catalog = normalizeM365Catalog(payload)
        setTargetAvailability(runtime, { status: 'ready' })
        return catalog
      }
      catch (error) {
        if (isM365CatalogAccessDenied(error)) {
          markM365Unavailable(
            runtime,
            `M365 model catalog access denied (${error.status}); select a work account with gateway access and a Copilot subscription.`,
          )
        }
        throw error
      }
    },
    ensureReady: () => ensureM365TargetReady(runtime, deps),
    resolveModelFallbacks: knownModelIds => resolveM365ModelFallbacks(knownModelIds),
    rewriteUnadvertisedModel: (modelId, knownModelIds) => m365FallbackFor(modelId, knownModelIds),
    getQueueSnapshot: () => transport.snapshot(),
    syncQueueOptions: () => transport.syncOptions(),
  }
}
