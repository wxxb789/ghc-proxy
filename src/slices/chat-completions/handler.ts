import type { CapiRequestContext } from '~/core/capi'
import type { ModelMappingInfo } from '~/lib/request-logger'
import type { createUpstreamSignalFromConfig } from '~/lib/upstream-signal'
import type { ParsedRequest, PipelineResult } from '~/pipeline/runner'
import type { RouteTarget, TargetCallContext } from '~/targets'
import type { ChatCompletionsPayload } from '~/types'

import consola from 'consola'
import { isImageOnlyModel } from '~/core/capabilities'
import { normalizeChatRequestContext } from '~/core/capi'
import { applyChatCompletionsTokenParam } from '~/core/responses-upstream/parameter-filter'
import { debugJson } from '~/lib/debug-log'
import { throwInvalidRequestError } from '~/lib/error'
import { runStrategy } from '~/lib/execution-strategy'
import { appendModelStepInPlace } from '~/lib/request-logger'
import { runPipeline } from '~/pipeline/runner'
import { runtimeStore } from '~/state'

import { checkChatCompletionsFallbackTarget } from './fallback-eligibility'
import { OpenAIChatAdapter } from './openai-chat-adapter'
import { parseOpenAIChatPayload } from './schema'
import { createChatCompletionsStrategy } from './strategy'

interface ChatCompletionsStrategyContext {
  requestId: string
  routeTarget: RouteTarget
  callContext: TargetCallContext
  payload: ChatCompletionsPayload
  upstreamSignal: ReturnType<typeof createUpstreamSignalFromConfig>
  requestContext: Partial<CapiRequestContext>
  modelMapping: ModelMappingInfo
}

const CHAT_COMPLETIONS_STRATEGY_NAME = 'chat-completions'
export const CHAT_COMPLETIONS_STRATEGY_NAMES = [CHAT_COMPLETIONS_STRATEGY_NAME] as const

const chatCompletionsStrategy = {
  name: CHAT_COMPLETIONS_STRATEGY_NAME,
  async execute(ctx: ChatCompletionsStrategyContext) {
    const adapter = new OpenAIChatAdapter()
    const plan = adapter.toCapiPlan(ctx.payload, {
      requestContext: ctx.requestContext,
    })
    appendModelStepInPlace(ctx.modelMapping, 'MODEL_RESOLVE', plan.resolvedModel)
    consola.debug('Streaming response')
    const strategy = createChatCompletionsStrategy(ctx.routeTarget, adapter, plan, {
      ...ctx.callContext,
      signal: ctx.upstreamSignal.signal,
    })
    return await runStrategy(strategy, ctx.upstreamSignal, {
      onStreamError: error => runtimeStore.recordStreamError(ctx.requestId, error),
    })
  },
}

function parseChatRequest(body: unknown, headers: Headers): ParsedRequest<ChatCompletionsPayload> {
  const payload = parseOpenAIChatPayload(body)
  return { payload, meta: { requestContext: normalizeChatRequestContext(payload, headers) } }
}

export interface CompletionCoreParams {
  body: unknown
  signal: AbortSignal
  headers: Headers
  requestId: string
  callerRequestId?: string
}

export type CompletionCoreResult = PipelineResult

export async function handleCompletionCore(
  { body, signal, headers, requestId, callerRequestId }: CompletionCoreParams,
): Promise<CompletionCoreResult> {
  return runPipeline<ChatCompletionsPayload, ChatCompletionsStrategyContext>(
    { body, signal, headers, requestId, callerRequestId },
    {
      parse: parseChatRequest,
      strategyEffect: () => 'strategy.chat_completions',
      strategy: chatCompletionsStrategy,
      checkFallbackTarget: checkChatCompletionsFallbackTarget,
      afterIngest({ payload }) {
        debugJson('Request payload:', payload, { tail: 400 })
        // Side-effect-only hook: forward the ingested payload unchanged (the
        // runner requires a returned payload; this is the no-substitution case).
        return payload
      },
      afterTransform({ payload, selectedModel }) {
        if (isImageOnlyModel(selectedModel))
          throwInvalidRequestError('This model only supports Images. Use /v1/images/generations or /v1/images/edits.', 'model')
        if (payload.max_tokens == null) {
          payload.max_tokens = selectedModel?.capabilities.limits.max_output_tokens
          debugJson('Set max_tokens to:', payload.max_tokens)
          if (payload.max_tokens != null)
            runtimeStore.requests.recordEffect(requestId, 'chat.max_tokens_defaulted')
        }

        // Runs last: some models reject `max_tokens` outright and want
        // `max_completion_tokens`, so the rename has to see the final value —
        // including the default injected just above.
        if (applyChatCompletionsTokenParam(payload, selectedModel))
          runtimeStore.requests.recordEffect(requestId, 'chat.max_tokens_renamed')
      },
      buildStrategyContext({ payload, meta, routeTarget, callContext, upstreamSignal, modelMapping, recovery }) {
        return {
          requestId: recovery.requestId,
          routeTarget,
          callContext,
          payload,
          upstreamSignal,
          requestContext: meta.requestContext ?? {},
          modelMapping,
        }
      },
    },
  )
}
