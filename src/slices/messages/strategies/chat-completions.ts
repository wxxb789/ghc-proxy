import type { AnthropicMessagesAdapter } from '../translators/anthropic-messages-adapter'
import type { CapiChatCompletionChunk, CapiChatCompletionResponse, CapiExecutionPlan } from '~/core/capi'
import type { ExecutionStrategy, SSEOutput, SSEStreamChunk } from '~/lib/execution-strategy'
import type { RouteTarget, StreamableResult, TargetCallContext } from '~/targets'

import consola from 'consola'
import { debugJson } from '~/lib/debug-log'
import { serializeAnthropicSSE } from '~/lib/sse-adapter'
import { isNonStreamingChatResponse, requireOp } from '~/targets'

type ChatCompletionsResult = StreamableResult<CapiChatCompletionResponse>

export function createMessagesViaChatCompletionsStrategy(
  routeTarget: RouteTarget,
  adapter: AnthropicMessagesAdapter,
  plan: CapiExecutionPlan,
  call: TargetCallContext & { signal: AbortSignal },
): ExecutionStrategy<ChatCompletionsResult, SSEStreamChunk> {
  let streamTranslator: ReturnType<AnthropicMessagesAdapter['createStreamSerializer']>
  let done = false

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
      debugJson('Non-streaming response from Copilot (full):', result, { space: 2 })
      const anthropicResponse = adapter.fromCapiResponse(
        result as Exclude<ChatCompletionsResult, AsyncIterable<SSEStreamChunk>>,
      )
      debugJson('Translated Anthropic response:', anthropicResponse)
      return anthropicResponse
    },

    translateStreamChunk(chunk): SSEOutput | SSEOutput[] | null {
      if (!streamTranslator) {
        streamTranslator = adapter.createStreamSerializer()
      }

      debugJson('Copilot raw stream event:', chunk)

      if (chunk.data === '[DONE]') {
        const finalEvents = streamTranslator.onDone()
        done = true
        return serializeAnthropicSSE(finalEvents)
      }

      if (!chunk.data) {
        return null
      }

      const parsed = JSON.parse(chunk.data) as CapiChatCompletionChunk
      const events = streamTranslator.onChunk(parsed)

      return serializeAnthropicSSE(events)
    },

    onStreamDone() {
      // Safety net: if the upstream closes without sending [DONE],
      // ensure message_delta/message_stop are still emitted.
      // No-op when [DONE] already triggered onDone() (idempotent guard).
      if (!streamTranslator) {
        return null
      }
      const finalEvents = streamTranslator.onDone()
      return serializeAnthropicSSE(finalEvents)
    },

    shouldBreakStream() {
      return done
    },

    onStreamError(error) {
      consola.error('Error streaming Anthropic response:', error)
      if (!streamTranslator) {
        streamTranslator = adapter.createStreamSerializer()
      }
      const errorEvents = streamTranslator.onError(error)
      return serializeAnthropicSSE(errorEvents)
    },
  }
}
