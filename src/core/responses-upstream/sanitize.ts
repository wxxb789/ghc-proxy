import type { Model } from '~/types'
import type { AnthropicMessagesPayload } from '~/types/anthropic'

import consola from 'consola'
import { supportsAdaptiveThinking, supportsOutputConfig } from '~/core/capabilities'
import { SignatureCodec } from '~/core/responses-upstream/signature-codec'

export function filterThinkingBlocksForNativeMessages(
  anthropicPayload: AnthropicMessagesPayload,
): number {
  let removed = 0
  for (const message of anthropicPayload.messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) {
      continue
    }
    message.content = message.content.filter((block) => {
      if (block.type !== 'thinking') {
        return true
      }
      const keep = Boolean(
        block.thinking
        && block.thinking !== 'Thinking...'
        && block.signature
        && !SignatureCodec.isReasoningSignature(block.signature)
        && !SignatureCodec.isCompactionSignature(block.signature),
      )
      if (!keep)
        removed++
      return keep
    })
  }
  return removed
}

// Canonical Anthropic effort ordering: low < medium < high < xhigh < max.
// `xhigh` (added in Opus 4.7) sits between `high` and `max`. The array index is
// used as the rank when clamping an unsupported effort down to a model's
// highest advertised level, so this order must match the upstream ranking.
const OUTPUT_CONFIG_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type OutputConfigEffort = typeof OUTPUT_CONFIG_EFFORTS[number]

const OUTPUT_CONFIG_EFFORT_RANK = new Map<OutputConfigEffort, number>(
  OUTPUT_CONFIG_EFFORTS.map((effort, index) => [effort, index]),
)

function isOutputConfigEffort(value: string): value is OutputConfigEffort {
  return OUTPUT_CONFIG_EFFORT_RANK.has(value as OutputConfigEffort)
}

export function normalizeOutputConfigEffort(
  effort: OutputConfigEffort,
  model: Model | undefined,
): OutputConfigEffort | undefined {
  return clampEffortToAdvertised(
    effort,
    model?.capabilities.supports.reasoning_effort,
  )
}

/**
 * Clamp an effort to the highest level a model actually advertises.
 *
 * Probed 2026-07-26 (`scripts/probes/effort-and-tokens.ts`): every rejected
 * ranked level was also unadvertised. The converse does not hold —
 * `grok-4.5` accepts `minimal` and `xhigh` without advertising them (probed
 * 2026-08-04, `docs/research/grok-4.5-schema.md`) — so the advertised list is
 * a safe floor, not an exact set. The levels are also NOT an ordered ladder
 * every model implements a prefix of — `claude-opus-4.6` and
 * `claude-sonnet-4.6` advertise `max` but not `xhigh`, and reject `xhigh` while
 * accepting `max`. So the target must be derived from the advertised list, not
 * from a fixed fallback.
 *
 * Levels outside the Anthropic `output_config` vocabulary (`none`, `minimal`)
 * are filtered out first: they are valid clamp *inputs* on the Responses
 * boundary but never valid clamp *targets*, since silently landing on `none`
 * would disable reasoning the caller asked for.
 *
 * Returns undefined when the model advertises nothing usable, which callers
 * treat as "leave the request alone".
 */
export function clampEffortToAdvertised(
  effort: OutputConfigEffort,
  advertised: Array<string> | undefined,
): OutputConfigEffort | undefined {
  const supportedEfforts = advertised?.filter(isOutputConfigEffort)
  if (!supportedEfforts?.length) {
    return undefined
  }

  if (supportedEfforts.includes(effort)) {
    return effort
  }

  return supportedEfforts.reduce((highest, current) => {
    const highestRank = OUTPUT_CONFIG_EFFORT_RANK.get(highest) ?? -1
    const currentRank = OUTPUT_CONFIG_EFFORT_RANK.get(current) ?? -1
    return currentRank > highestRank ? current : highest
  })
}

/**
 * Lowest ranked level a model advertises.
 *
 * Used when an unranked Responses value has to move onto the ladder (see
 * `rewriteRejectedUnrankedEffort`). Levels outside the Anthropic
 * `output_config` vocabulary are filtered out for the same reason as in
 * {@link clampEffortToAdvertised}: `none` and `minimal` are never safe clamp
 * targets.
 */
export function lowestAdvertisedRankedEffort(
  advertised: Array<string> | undefined,
): OutputConfigEffort | undefined {
  const supportedEfforts = advertised?.filter(isOutputConfigEffort)
  if (!supportedEfforts?.length) {
    return undefined
  }

  return supportedEfforts.reduce((lowest, current) =>
    (OUTPUT_CONFIG_EFFORT_RANK.get(current) ?? 0) < (OUTPUT_CONFIG_EFFORT_RANK.get(lowest) ?? 0)
      ? current
      : lowest)
}

export function hasOutputConfigFormat(payload: AnthropicMessagesPayload | undefined): boolean {
  return payload?.output_config?.format != null
}

/**
 * Whether {@link reduceOutputFormatForNativeMessages} can produce a
 * native-acceptable format without dropping a caller guarantee.
 *
 * Split from the reducer so strategy selection stays a pure predicate.
 */
export function canReduceOutputFormatForNativeMessages(
  payload: AnthropicMessagesPayload | undefined,
): boolean {
  const format = payload?.output_config?.format
  return !format || (format.strict === undefined && format.description === undefined)
}

/**
 * Reduce `output_config.format` to the shape Copilot's native `/v1/messages`
 * accepts.
 *
 * Probed 2026-07-26 (`scripts/probes/messages/output-format.ts`): native
 * Messages serves a bare `{ type, schema }` on every model that advertises
 * `structured_outputs`, but rejects every optional Anthropic annotation —
 * `output_config.format.name: Extra inputs are not permitted`, same for
 * `description` and `strict`. The Anthropic schema allows all three, so a
 * caller can legitimately send them.
 *
 * Only `name` is dropped here, and only because it is a pure label: Anthropic
 * documents no effect on the reply, and the Responses translator has to invent
 * one when the caller omits it. `description` and `strict` both influence the
 * reply — one guides the model's output, the other promises the schema is
 * enforced — so {@link canReduceOutputFormatForNativeMessages} keeps those
 * requests off this path entirely rather than quietly reducing them here.
 */
export function reduceOutputFormatForNativeMessages(
  payload: AnthropicMessagesPayload,
): boolean {
  const format = payload.output_config?.format
  if (!format || format.name === undefined) {
    return false
  }

  payload.output_config = {
    ...payload.output_config,
    format: { type: format.type, schema: format.schema },
  }
  return true
}

// Heuristic mapping from Anthropic classic `budget_tokens` to an adaptive
// `output_config.effort`. The result is clamped against the model's advertised
// efforts by `sanitizeOutputConfig` afterwards, so this only needs to pick a
// sensible tier from the requested budget.
function budgetTokensToEffort(budget: number): OutputConfigEffort {
  if (budget >= 24000) {
    return 'high'
  }
  if (budget >= 8000) {
    return 'medium'
  }
  return 'low'
}

/**
 * Models whose upstream `/v1/messages` endpoint only accepts the adaptive
 * thinking API reject the classic `thinking.type: "enabled"` shape with a 400.
 * Convert `enabled` → `adaptive` (+ derive `output_config.effort` from the
 * requested `budget_tokens`) for those models before forwarding. Models that
 * do not advertise `adaptive_thinking` keep the classic `enabled` shape.
 *
 * Must run before `sanitizeOutputConfig` so the derived effort is normalized
 * against the model's advertised efforts.
 */
export function convertEnabledThinkingToAdaptive(
  payload: AnthropicMessagesPayload,
  model: Model | undefined,
): boolean {
  if (payload.thinking?.type !== 'enabled') {
    return false
  }
  if (!supportsAdaptiveThinking(model)) {
    return false
  }

  const budget = payload.thinking.budget_tokens
  payload.thinking = { type: 'adaptive' }

  // Only derive an effort for models that accept output_config; sanitizeOutputConfig
  // would otherwise strip the injected object right afterwards for reject-list models.
  if (payload.output_config?.effort == null && supportsOutputConfig(model)) {
    payload.output_config = {
      ...payload.output_config,
      effort: budgetTokensToEffort(budget),
    }
  }
  return true
}
/**
 * Normalize `output_config` for the native `/v1/messages` boundary.
 *
 * Rebuilds nothing it does not have to: the effort is clamped in place and
 * every other key is preserved. `output_config` is loose at ingress precisely
 * so newer Anthropic fields can reach a model that may accept them — dropping
 * them here would move the failure from a visible 400 to a silent semantic
 * change, which is worse.
 */
export function sanitizeOutputConfig(
  payload: AnthropicMessagesPayload,
  model: Model | undefined,
): boolean {
  if (!payload.output_config) {
    return false
  }

  if (!supportsOutputConfig(model)) {
    delete payload.output_config
    return true
  }

  const effort = payload.output_config.effort
  if (effort == null) {
    // A null effort is a no-op, but the object may still carry `format` — the
    // usual shape of a structured-output request, which sends no effort at all.
    // Deleting the container here would drop the caller's schema silently.
    if (payload.output_config.format) {
      const hadEffort = 'effort' in payload.output_config
      delete payload.output_config.effort
      return hadEffort
    }
    delete payload.output_config
    return true
  }

  const normalized = normalizeOutputConfigEffort(effort, model) ?? effort
  payload.output_config.effort = normalized
  return normalized !== effort
}

function normalizeCacheControlBlock(obj: Record<string, unknown>): boolean {
  if (obj.cache_control && typeof obj.cache_control === 'object') {
    const cacheControl = obj.cache_control as Record<string, unknown>
    if (!Object.keys(cacheControl).some(key => key !== 'type'))
      return false
    obj.cache_control = { type: cacheControl.type }
    return true
  }
  return false
}

export function sanitizeCacheControl(payload: AnthropicMessagesPayload): number {
  let sanitized = 0
  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (normalizeCacheControlBlock(block as unknown as Record<string, unknown>))
        sanitized++
    }
  }

  for (const message of payload.messages) {
    if (normalizeCacheControlBlock(message as unknown as Record<string, unknown>))
      sanitized++
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (normalizeCacheControlBlock(block as unknown as Record<string, unknown>))
          sanitized++
      }
    }
  }

  if (payload.tools) {
    for (const tool of payload.tools) {
      if (normalizeCacheControlBlock(tool as unknown as Record<string, unknown>))
        sanitized++
    }
  }
  return sanitized
}

/**
 * Drop `top_p` when `temperature` is also present.
 *
 * Copilot's native `/v1/messages` endpoint rejects the pair outright for
 * non-reasoning Claude models:
 *
 *   `temperature` and `top_p` cannot both be specified for this model.
 *   Please use only one.
 *
 * Probed 2026-07-26 (`scripts/probes/sampling-params.ts`): reproduced on
 * claude-sonnet-4.5 and claude-haiku-4.5; every reasoning model accepted both.
 * Rather than leak a 400 for a combination clients send routinely, the proxy
 * keeps `temperature` — the more widely used control, and the one both the
 * Anthropic and OpenAI defaults are expressed in — and drops `top_p`.
 *
 * Applied unconditionally on this boundary: models that accept the pair are
 * unaffected in practice, since sending only `temperature` is always valid.
 */
export function sanitizeExclusiveSamplingParams(payload: AnthropicMessagesPayload): boolean {
  if (payload.temperature === undefined || payload.top_p === undefined) {
    return false
  }

  consola.warn(
    `Dropped top_p=${payload.top_p}: Copilot rejects temperature and top_p together on /v1/messages. `
    + `Keeping temperature=${payload.temperature}.`,
  )
  delete payload.top_p
  return true
}
