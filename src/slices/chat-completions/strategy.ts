import type { OpenAIChatAdapter } from './openai-chat-adapter'
import type { CapiChatCompletionChunk, CapiChatCompletionResponse, CapiExecutionPlan } from '~/core/capi'
import type { ExecutionStrategy, SSEStreamChunk } from '~/lib/execution-strategy'
import type { RouteTarget, StreamableResult, TargetCallContext } from '~/targets'

import { debugJson } from '~/lib/debug-log'
import { passthroughSSEChunk } from '~/lib/execution-strategy'
import { isNonStreamingChatResponse, requireOp } from '~/targets'

type ChatCompletionsResult = StreamableResult<CapiChatCompletionResponse>

export function createChatCompletionsStrategy(
  routeTarget: RouteTarget,
  adapter: OpenAIChatAdapter,
  plan: CapiExecutionPlan,
  call: TargetCallContext & { signal: AbortSignal },
): ExecutionStrategy<ChatCompletionsResult, SSEStreamChunk> {
  return {
    execute() {
      return requireOp(routeTarget, 'chatCompletions')(plan.payload, {
        ...call,
        initiator: plan.initiator,
        requestContext: plan.requestContext,
      })
    },

    isStream(result): result is ChatCompletionsResult & AsyncIterable<SSEStreamChunk> {
      return !isNonStreamingChatResponse(result)
    },

    translateResult(result) {
      debugJson('Non-streaming response:', result)
      return adapter.fromCapiResponse(result as Exclude<ChatCompletionsResult, AsyncIterable<SSEStreamChunk>>)
    },

    translateStreamChunk(chunk) {
      debugJson('Streaming chunk:', chunk)
      if (chunk.data === '[DONE]') {
        return passthroughSSEChunk(chunk, chunk.data)
      }

      if (!chunk.data) {
        return null
      }

      const sanitizedChunk = adapter.serializeStreamChunk(
        JSON.parse(chunk.data) as CapiChatCompletionChunk,
      )
      return passthroughSSEChunk(chunk, JSON.stringify(sanitizedChunk))
    },
  }
}
