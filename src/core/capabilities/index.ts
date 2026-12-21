import type { Model } from '~/types'

export const CHAT_COMPLETIONS_ENDPOINT = '/chat/completions' as const
export const RESPONSES_ENDPOINT = '/responses' as const
export const MESSAGES_ENDPOINT = '/v1/messages' as const
export const SYSTEMONE_ENDPOINT = '/v1/systemone' as const
export const DECISIONS_ENDPOINT = '/v1/decisions' as const
export const IMAGES_GENERATIONS_ENDPOINT = '/v1/images/generations' as const
export const IMAGES_EDITS_ENDPOINT = '/v1/images/edits' as const

/**
 * Models whose upstream `/v1/messages` endpoint rejects the `output_config`
 * field with "Extra inputs are not permitted".
 *
 * Verified via `scripts/probes/messages/output-config.ts` (2026-03-14); the
 * probe enumerates the live `/models` surface, so this list only ever covers
 * models that existed on the probe date. `claude-sonnet-4` was dropped
 * 2026-07-26 after leaving that surface.
 * When new models appear, re-run the probe and update this list.
 */
const MODELS_REJECTING_OUTPUT_CONFIG = new Set([
  'claude-sonnet-4.5',
  'claude-haiku-4.5',
])

/**
 * Models that advertise `structured_outputs` but cannot serve it on native
 * `/v1/messages`, because a Google Cloud organization policy blocks the feature
 * for the Vertex-served deployment:
 *
 *   Organization Policy constraint constraints/vertexai.allowedPartnerModelFeatures
 *   violated for `projects/<id>` attempting to use a disallowed feature
 *   structured_outputs for Partner model claude-opus-4-7
 *
 * Probed 2026-07-26 (`scripts/probes/messages/output-format.ts`). This is an
 * account-scoped policy rather than a protocol limit — it names a specific GCP
 * project, so another Copilot subscriber may see different results, and the
 * policy can be changed without notice. It is therefore an explicit ID list
 * bounded in time, not a rule derived from the payload shape: re-run the probe
 * when models change, and delete entries that start passing.
 */
const MODELS_BLOCKING_NATIVE_STRUCTURED_OUTPUT = new Set([
  'claude-opus-4.7',
  'claude-sonnet-4.6',
])

/**
 * Pure model capability predicates — zero global state, zero `ModelCache` reads.
 * Shared identically by strategy selection, overload-fallback eligibility,
 * bridge validation, sanitizers, and Dashboard projections.
 */
export function supportsEndpoint(model: Model | undefined, endpoint: string): boolean {
  return model?.supported_endpoints?.includes(endpoint) ?? false
}

export function isImageOnlyModel(model: Model | undefined): boolean {
  return (supportsEndpoint(model, IMAGES_GENERATIONS_ENDPOINT)
    || supportsEndpoint(model, IMAGES_EDITS_ENDPOINT))
  && !supportsEndpoint(model, CHAT_COMPLETIONS_ENDPOINT)
  && !supportsEndpoint(model, MESSAGES_ENDPOINT)
  && !supportsEndpoint(model, RESPONSES_ENDPOINT)
}

export function supportsToolCalls(model: Model | undefined): boolean {
  return model?.capabilities?.supports?.tool_calls ?? false
}

export function supportsParallelToolCalls(model: Model | undefined): boolean {
  return model?.capabilities?.supports?.parallel_tool_calls === true
}

export function supportsStreaming(model: Model | undefined): boolean {
  return model?.capabilities?.supports?.streaming !== false
}

export function supportsAdaptiveThinking(model: Model | undefined): boolean {
  return model?.capabilities?.supports?.adaptive_thinking ?? false
}

export function supportsVision(model: Model | undefined): boolean {
  return model?.capabilities?.supports?.vision ?? false
}

export function supportsReasoningEffort(model: Model | undefined): boolean {
  return (model?.capabilities?.supports?.reasoning_effort?.length ?? 0) > 0
}

export function supportsOutputConfig(model: Model | undefined): boolean {
  if (!model)
    return true
  return !MODELS_REJECTING_OUTPUT_CONFIG.has(model.id)
}

export function supportsStructuredOutputs(model: Model | undefined): boolean {
  if (!model || MODELS_BLOCKING_NATIVE_STRUCTURED_OUTPUT.has(model.id))
    return false
  return model.capabilities?.supports?.structured_outputs ?? false
}

/**
 * What a request explicitly asks of the model serving it.
 * Each slice derives these needs from its own payload shape; matching them
 * against advertised model capabilities is evaluated once here.
 */
export interface ModelCapabilityRequirements {
  tools: boolean
  parallelToolCalls: boolean
  streaming: boolean
  vision: boolean
  reasoningEffort: boolean
  thinking: boolean
}

export type CompatibilityReason
  = | 'unsupported-tools'
    | 'unsupported-parallel-tools'
    | 'unsupported-streaming'
    | 'unsupported-vision'
    | 'unsupported-reasoning'
    | 'unsupported-thinking'

export type CompatibilityResult
  = | { readonly ok: true }
    | { readonly ok: false, readonly reason: CompatibilityReason }

export function evaluateModelCompatibility(
  requirements: ModelCapabilityRequirements,
  model: Model,
): CompatibilityResult {
  if (requirements.tools && !supportsToolCalls(model))
    return { ok: false, reason: 'unsupported-tools' }
  if (requirements.parallelToolCalls && !supportsParallelToolCalls(model))
    return { ok: false, reason: 'unsupported-parallel-tools' }
  if (requirements.streaming && !supportsStreaming(model))
    return { ok: false, reason: 'unsupported-streaming' }
  if (requirements.vision && !supportsVision(model))
    return { ok: false, reason: 'unsupported-vision' }
  if (requirements.reasoningEffort && !supportsReasoningEffort(model))
    return { ok: false, reason: 'unsupported-reasoning' }
  if (
    requirements.thinking
    && !supportsAdaptiveThinking(model)
    && !supportsReasoningEffort(model)
  ) {
    return { ok: false, reason: 'unsupported-thinking' }
  }
  return { ok: true }
}

/** Pure Responses execution-strategy selection without reading global stores. */
export function selectResponsesStrategy(
  model: Model | undefined,
  options: { chatFallbackEnabled: boolean },
): 'responses-passthrough' | 'responses-chat-completions' | undefined {
  if (supportsEndpoint(model, RESPONSES_ENDPOINT))
    return 'responses-passthrough'
  if (options.chatFallbackEnabled && supportsEndpoint(model, CHAT_COMPLETIONS_ENDPOINT))
    return 'responses-chat-completions'
  return undefined
}

/** Pure Messages execution-strategy selection without reading global stores. */
export function selectMessagesStrategy(
  model: Model | undefined,
  options: {
    applyCopilotNativeSanitization: boolean
    hasOutputConfigFormat: boolean
    canReduceOutputFormatForNative: boolean
  },
): 'native-messages' | 'responses-api' | 'chat-completions' | 'unavailable' {
  if (isImageOnlyModel(model))
    return 'unavailable'
  const canUseNative = supportsEndpoint(model, MESSAGES_ENDPOINT) && (
    !options.applyCopilotNativeSanitization
    || !options.hasOutputConfigFormat
    || (supportsOutputConfig(model)
      && supportsStructuredOutputs(model)
      && options.canReduceOutputFormatForNative)
  )
  if (canUseNative)
    return 'native-messages'
  if (supportsEndpoint(model, RESPONSES_ENDPOINT))
    return 'responses-api'
  return 'chat-completions'
}
