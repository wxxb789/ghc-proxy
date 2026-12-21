import type { CapiRequestContext } from '~/core/capi'
import type { StrategyEntry } from '~/dispatch'
import type { ModelMappingInfo } from '~/lib/request-logger'
import type { createUpstreamSignalFromConfig } from '~/lib/upstream-signal'
import type { RouteTarget, TargetCallContext } from '~/targets'
import type { Model } from '~/types'
import type { AnthropicMessagesPayload } from '~/types/anthropic'

import consola from 'consola'
import { selectMessagesStrategy } from '~/core/capabilities'
import { getResponsesRequestOptions } from '~/core/responses-upstream/context-management'
import { clampMessagesOutputTokens } from '~/core/responses-upstream/parameter-filter'
import { canReduceOutputFormatForNativeMessages, convertEnabledThinkingToAdaptive, filterThinkingBlocksForNativeMessages, hasOutputConfigFormat, reduceOutputFormatForNativeMessages, sanitizeCacheControl, sanitizeExclusiveSamplingParams, sanitizeOutputConfig } from '~/core/responses-upstream/sanitize'
import { createResponsesTerminalObservers, shapeResponsesUpstreamPayload } from '~/core/responses-upstream/upstream'
import { StrategyRegistry } from '~/dispatch'
import { debugJson } from '~/lib/debug-log'
import { throwInvalidRequestError, withTranslationErrors } from '~/lib/error'
import { runStrategy } from '~/lib/execution-strategy'
import { appendModelStepInPlace } from '~/lib/request-logger'
import { translateAnthropicToResponsesPayload } from '~/slices/messages/translators/anthropic-to-responses'

import { configStore, getCurrentRouteTarget, runtimeStore } from '~/state'
import { createAnthropicAdapter } from './shared'
import { createMessagesViaChatCompletionsStrategy } from './strategies/chat-completions'
import { createNativeMessagesStrategy } from './strategies/native-messages'
import { createMessagesViaResponsesStrategy } from './strategies/responses-api'

export interface StrategyContext {
  requestId: string
  routeTarget: RouteTarget
  callContext: TargetCallContext
  anthropicPayload: AnthropicMessagesPayload
  anthropicBetaHeader: string | undefined
  selectedModel: Model | undefined
  upstreamSignal: ReturnType<typeof createUpstreamSignalFromConfig>
  headers: Headers
  requestContext: Partial<CapiRequestContext>
  modelMapping: ModelMappingInfo
}

export function resolveMessagesStrategyName(
  model: Model | undefined,
  payload?: AnthropicMessagesPayload,
): 'native-messages' | 'responses-api' | 'chat-completions' | 'unavailable' {
  return selectMessagesStrategy(model, {
    applyCopilotNativeSanitization: getCurrentRouteTarget().policy.applyCopilotNativeMessagesSanitizers,
    hasOutputConfigFormat: hasOutputConfigFormat(payload),
    canReduceOutputFormatForNative: canReduceOutputFormatForNativeMessages(payload),
  })
}

const BARE_OUTPUT_FORMAT_PROBE: AnthropicMessagesPayload = {
  model: '',
  max_tokens: 1,
  messages: [],
  output_config: { format: { type: 'json_schema', schema: { type: 'object' } } },
}

/** Checks a bare `output_config.format` (`{ type, schema }`), not every payload shape. */
export function canServeMessagesOutputFormat(model: Model | undefined): boolean {
  const strategy = resolveMessagesStrategyName(model, BARE_OUTPUT_FORMAT_PROBE)
  return strategy === 'native-messages' || strategy === 'responses-api'
}

const nativeMessagesEntry: StrategyEntry<StrategyContext> = {
  name: 'native-messages',
  canHandle: (model, ctx) => resolveMessagesStrategyName(model, ctx?.anthropicPayload) === 'native-messages',
  async execute(ctx) {
    const sanitizeForCopilot = ctx.routeTarget.policy.applyCopilotNativeMessagesSanitizers
    if (sanitizeForCopilot && convertEnabledThinkingToAdaptive(ctx.anthropicPayload, ctx.selectedModel))
      runtimeStore.requests.recordEffect(ctx.requestId, 'messages.thinking_adapted')
    const filteredThinkingBlocks = filterThinkingBlocksForNativeMessages(ctx.anthropicPayload)
    if (filteredThinkingBlocks > 0) {
      runtimeStore.requests.recordEffect(
        ctx.requestId,
        'messages.thinking_blocks_filtered',
        filteredThinkingBlocks,
      )
    }
    if (sanitizeForCopilot && sanitizeOutputConfig(ctx.anthropicPayload, ctx.selectedModel))
      runtimeStore.requests.recordEffect(ctx.requestId, 'messages.output_config_sanitized')
    if (sanitizeForCopilot && reduceOutputFormatForNativeMessages(ctx.anthropicPayload))
      runtimeStore.requests.recordEffect(ctx.requestId, 'messages.output_format_reduced')
    if (sanitizeExclusiveSamplingParams(ctx.anthropicPayload))
      runtimeStore.requests.recordEffect(ctx.requestId, 'messages.sampling_filtered')
    const sanitizedCacheControl = sanitizeCacheControl(ctx.anthropicPayload)
    if (sanitizedCacheControl > 0) {
      runtimeStore.requests.recordEffect(
        ctx.requestId,
        'messages.cache_control_sanitized',
        sanitizedCacheControl,
      )
    }
    if (clampMessagesOutputTokens(ctx.anthropicPayload, ctx.selectedModel))
      runtimeStore.requests.recordEffect(ctx.requestId, 'messages.output_tokens_lowered')

    const strategy = createNativeMessagesStrategy(
      ctx.routeTarget,
      ctx.anthropicPayload,
      {
        ...ctx.callContext,
        signal: ctx.upstreamSignal.signal,
        anthropicBetaHeader: ctx.anthropicBetaHeader,
        requestContext: ctx.requestContext,
        anthropicVersion: ctx.headers.get('anthropic-version')?.trim() || undefined,
        sessionSeed: ctx.headers.get('x-session-id') || ctx.headers.get('x-claude-code-session-id') || ctx.headers.get('x-conversation-id') || undefined,
        interactionId: ctx.headers.get('x-interactionid') || ctx.headers.get('x-claude-code-prompt-id') || undefined,
        correlationVector: ctx.headers.get('x-cv') || undefined,
      },
    )
    return await runStrategy(strategy, ctx.upstreamSignal, {
      onStreamError: error => runtimeStore.recordStreamError(ctx.requestId, error),
    })
  },
}

const responsesApiEntry: StrategyEntry<StrategyContext> = {
  name: 'responses-api',
  canHandle: (model, ctx) => resolveMessagesStrategyName(model, ctx?.anthropicPayload) === 'responses-api',
  async execute(ctx) {
    const responsesPayload = withTranslationErrors(() =>
      translateAnthropicToResponsesPayload(ctx.anthropicPayload, {
        reasoningEffortResolver: model => configStore.getReasoningEffort(model),
        supportedEfforts: ctx.selectedModel?.capabilities.supports.reasoning_effort,
      }),
    )

    shapeResponsesUpstreamPayload(responsesPayload, ctx.selectedModel, ctx.requestId)

    const { vision, initiator } = getResponsesRequestOptions(responsesPayload)
    const strategy = createMessagesViaResponsesStrategy(
      ctx.routeTarget,
      responsesPayload,
      {
        ...ctx.callContext,
        vision,
        initiator,
        signal: ctx.upstreamSignal.signal,
        requestContext: ctx.requestContext,
        ...createResponsesTerminalObservers(ctx.requestId, ctx.upstreamSignal),
      },
    )
    return await runStrategy(strategy, ctx.upstreamSignal, {
      onStreamError: error => runtimeStore.recordStreamError(ctx.requestId, error),
    })
  },
}

const chatCompletionsEntry: StrategyEntry<StrategyContext> = {
  name: 'chat-completions',
  canHandle: (model, ctx) => resolveMessagesStrategyName(model, ctx?.anthropicPayload) === 'chat-completions',
  async execute(ctx) {
    if (hasOutputConfigFormat(ctx.anthropicPayload)) {
      throwInvalidRequestError(
        'Anthropic output_config.format requires a model whose native Messages endpoint accepts output_config, or Responses endpoint support.',
        'output_config.format',
        'unsupported_output_config_format',
      )
    }

    const adapter = createAnthropicAdapter()
    const plan = withTranslationErrors(() =>
      adapter.toCapiPlan(ctx.anthropicPayload, {
        requestContext: ctx.requestContext,
      }),
    )

    appendModelStepInPlace(ctx.modelMapping, 'MODEL_RESOLVE', plan.resolvedModel)

    consola.debug(
      'Claude Code requested model:',
      ctx.anthropicPayload.model,
      '-> Copilot model:',
      plan.resolvedModel,
    )
    debugJson('Planned Copilot request payload:', plan.payload)

    const strategy = createMessagesViaChatCompletionsStrategy(
      ctx.routeTarget,
      adapter,
      plan,
      { ...ctx.callContext, signal: ctx.upstreamSignal.signal },
    )
    return await runStrategy(strategy, ctx.upstreamSignal, {
      onStreamError: error => runtimeStore.recordStreamError(ctx.requestId, error),
    })
  },
}

export const defaultStrategyRegistry = new StrategyRegistry<StrategyContext>()
defaultStrategyRegistry.register(nativeMessagesEntry)
defaultStrategyRegistry.register(responsesApiEntry)
defaultStrategyRegistry.register(chatCompletionsEntry)
