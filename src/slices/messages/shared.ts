import { inferModelFamily } from '~/core/capi'
import { getEffectiveModelFallbackConfig, resolveModel } from '~/lib/model-resolver'
import { modelCache } from '~/state'
import { AnthropicMessagesAdapter } from './translators/anthropic-messages-adapter'

/**
 * Creates a shared AnthropicMessagesAdapter with standard model resolution
 * and capability detection. Used by both messages handler and count-tokens handler.
 */
export function createAnthropicAdapter(): AnthropicMessagesAdapter {
  const knownModelIds = modelCache.getModelIdSet()
  const fallbackConfig = getEffectiveModelFallbackConfig()

  return new AnthropicMessagesAdapter({
    modelResolver: (model: string) => resolveModel(model, knownModelIds, fallbackConfig),
    getModelCapabilities: model => ({
      supportsThinkingBudget: inferModelFamily(model) === 'claude',
    }),
  })
}
