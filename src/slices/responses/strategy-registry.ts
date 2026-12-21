import type { CapiRequestContext } from '~/core/capi'
import type { StrategyEntry } from '~/dispatch'
import type { createUpstreamSignalFromConfig } from '~/lib/upstream-signal'
import type { ResponsesChatRequest } from '~/slices/responses/translators/chat-bridge-types'
import type { RouteTarget, TargetCallContext } from '~/targets'
import type { ResponsesPayload, ResponsesResult } from '~/types'

import { resolveInitiator } from '~/core/capi/request-context'
import { StrategyRegistry } from '~/dispatch'
import { runStrategy } from '~/lib/execution-strategy'
import { runtimeStore } from '~/state'

import { createResponsesViaChatCompletionsStrategy } from './chat-completions'
import { createResponsesPassthroughStrategy } from './strategy'

export interface ResponsesStrategyContext {
  requestId: string
  routeTarget: RouteTarget
  callContext: TargetCallContext
  payload: ResponsesPayload
  chatRequest?: ResponsesChatRequest
  upstreamSignal: ReturnType<typeof createUpstreamSignalFromConfig>
  requestContext: Partial<CapiRequestContext>
  vision: boolean
  initiator: 'user' | 'agent'
  decorateResponse?: (response: ResponsesResult) => ResponsesResult
  onTerminalResponse?: (response: ResponsesResult) => void
  onStreamEndWithoutTerminal?: () => void
}

const responsesPassthroughEntry: StrategyEntry<ResponsesStrategyContext> = {
  name: 'responses-passthrough',
  canHandle: (_model, ctx) => !ctx?.chatRequest,
  async execute(ctx) {
    const strategy = createResponsesPassthroughStrategy(ctx.routeTarget, ctx.payload, {
      ...ctx.callContext,
      vision: ctx.vision,
      initiator: resolveInitiator(ctx.initiator, ctx.requestContext),
      requestContext: ctx.requestContext,
      signal: ctx.upstreamSignal.signal,
      mapResponse: ctx.decorateResponse,
      onTerminalResponse: ctx.onTerminalResponse,
      onStreamEndWithoutTerminal: ctx.onStreamEndWithoutTerminal,
    })
    return await runStrategy(strategy, ctx.upstreamSignal, {
      onStreamError: error => runtimeStore.recordStreamError(ctx.requestId, error),
    })
  },
}

export const responsesStrategyRegistry = new StrategyRegistry<ResponsesStrategyContext>()
responsesStrategyRegistry.register(responsesPassthroughEntry)
responsesStrategyRegistry.register({
  name: 'responses-chat-completions',
  canHandle: (_model, ctx) => Boolean(ctx?.chatRequest),
  async execute(ctx) {
    const strategy = createResponsesViaChatCompletionsStrategy(ctx)
    return runStrategy(strategy, ctx.upstreamSignal, {
      onStreamError: error => runtimeStore.recordStreamError(ctx.requestId, error),
    })
  },
})
