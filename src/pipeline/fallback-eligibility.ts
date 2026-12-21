import type { ModelCapabilityRequirements } from '~/core/capabilities'
import type { Model } from '~/types'

import { evaluateModelCompatibility } from '~/core/capabilities'

/**
 * Whether an overload-fallback target can serve a request. A rejection's
 * `reason` becomes the decision of the `fallback` recovery event.
 */
export type FallbackEligibility
  = | { ok: true }
    | { ok: false, reason: string }

export type FallbackRequirements = ModelCapabilityRequirements

export function checkFallbackRequirements(
  requirements: FallbackRequirements,
  target: Model,
): FallbackEligibility {
  return evaluateModelCompatibility(requirements, target)
}

export function hasTools(tools: unknown): boolean {
  return Array.isArray(tools) && tools.length > 0
}

/** Any requested effort other than an explicit `none` needs effort support. */
export function requestsReasoningEffort(effort: unknown): boolean {
  return effort !== undefined && effort !== 'none'
}

export function containsVisionPart(value: unknown): boolean {
  if (Array.isArray(value))
    return value.some(containsVisionPart)
  const record = asRecord(value)
  if (!record)
    return false
  if (record.type === 'image' || record.type === 'image_url' || record.type === 'input_image')
    return true
  return containsVisionPart(record.content)
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}
