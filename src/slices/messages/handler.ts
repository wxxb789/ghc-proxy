import type { StrategyContext as MessagesStrategyContext } from './strategy-registry'
import type { ProxyEffectId } from '~/observability/effects'

import type { ParsedRequest, PipelineResult } from '~/pipeline/runner'
import type { AnthropicMessagesPayload } from '~/types/anthropic'
import { isImageOnlyModel, MESSAGES_ENDPOINT, RESPONSES_ENDPOINT, supportsEndpoint } from '~/core/capabilities'
import { normalizeAnthropicRequestContext } from '~/core/capi'
import { CONTEXT_BETA_RE } from '~/core/responses-upstream/constants'
import { debugJson } from '~/lib/debug-log'
import { throwInvalidRequestError } from '~/lib/error'
import { runPipeline } from '~/pipeline/runner'
import { modelCache } from '~/state'

import { processAnthropicBetaHeader } from './beta-headers'
import { applyMessagesModelPolicy } from './compact-policy'
import { checkMessagesFallbackTarget } from './fallback-eligibility'
import { parseAnthropicMessagesPayload } from './schema'
import { defaultStrategyRegistry } from './strategy-registry'

const MESSAGES_STRATEGY_EFFECTS: Record<string, ProxyEffectId> = {
  'native-messages': 'strategy.native_messages',
  'responses-api': 'strategy.responses_translation',
  'chat-completions': 'strategy.chat_fallback',
}

function parseMessagesRequest(body: unknown, headers: Headers): ParsedRequest<AnthropicMessagesPayload> {
  const payload = parseAnthropicMessagesPayload(body)
  const requestContext = normalizeAnthropicRequestContext(payload, headers)
  const rawBeta = headers.get('anthropic-beta')
  const betaHeaders = rawBeta
    ? rawBeta.split(',').map(v => v.trim()).filter(Boolean)
    : undefined
  return { payload, meta: { requestContext, betaHeaders } }
}

export interface MessagesCoreParams {
  body: unknown
  signal: AbortSignal
  headers: Headers
  requestId: string
  callerRequestId?: string
}

export type MessagesCoreResult = PipelineResult

export async function handleMessagesCore(
  { body, signal, headers, requestId, callerRequestId }: MessagesCoreParams,
): Promise<MessagesCoreResult> {
  let anthropicBetaHeader: string | undefined

  return runPipeline<AnthropicMessagesPayload, MessagesStrategyContext>(
    { body, signal, headers, requestId, callerRequestId },
    {
      parse: parseMessagesRequest,
      modelPolicy(payload, { betaHeaders }) {
        const betaUpgraded = betaHeaders?.some(beta => CONTEXT_BETA_RE.test(beta))
        const routing = applyMessagesModelPolicy(payload, { betaUpgraded })
        if (routing.reason)
          return { tag: 'COMPACT', from: routing.originalModel, to: routing.routedModel }
      },
      preservePristineWhen(baseSourceModel) {
        const model = modelCache.findById(baseSourceModel)
        return !model || (!supportsEndpoint(model, MESSAGES_ENDPOINT) && !supportsEndpoint(model, RESPONSES_ENDPOINT))
      },
      strategyEffect: name => MESSAGES_STRATEGY_EFFECTS[name],
      strategyRegistry: defaultStrategyRegistry,
      checkFallbackTarget: checkMessagesFallbackTarget,
      afterIngest({ payload, headers: reqHeaders }) {
        debugJson('Anthropic request payload:', payload)

        anthropicBetaHeader = processAnthropicBetaHeader(
          reqHeaders.get('anthropic-beta'),
        )
        // Side-effect-only hook: forward the ingested payload unchanged. The
        // runner requires a returned payload (replacement callers return a
        // different one); returning ctx.payload is the no-substitution case.
        return payload
      },
      afterTransform({ selectedModel }) {
        if (isImageOnlyModel(selectedModel))
          throwInvalidRequestError('This model only supports Images. Use /v1/images/generations or /v1/images/edits.', 'model')
      },
      buildStrategyContext({ payload, meta, headers: reqHeaders, selectedModel, routeTarget, callContext, upstreamSignal, modelMapping, recovery }) {
        return {
          requestId: recovery.requestId,
          routeTarget,
          callContext,
          anthropicPayload: payload,
          anthropicBetaHeader,
          selectedModel,
          upstreamSignal,
          headers: reqHeaders,
          requestContext: meta.requestContext ?? {},
          modelMapping,
        }
      },
    },
  )
}
