import type { Model } from '~/types'
import { selectResponsesStrategy } from '~/core/capabilities'
import { configStore } from '~/state'

export function resolveResponsesStrategyName(model: Model | undefined): 'responses-passthrough' | 'responses-chat-completions' | undefined {
  return selectResponsesStrategy(model, {
    chatFallbackEnabled: configStore.isResponsesChatCompletionsFallbackEnabled(),
  })
}
