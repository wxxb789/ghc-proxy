import consola from 'consola'

import { m365FallbackFor } from '~/clients/m365-upstream'
import { authStore, configStore, modelCache } from '~/state'

// ── Types ──

export interface ModelRewriteResult {
  model: string
  originalModel: string
  reason?: 'AUTO_CORRECT' | 'CONFIG_REWRITE'
}

// ── Pre-request rewriting ──

/**
 * Unified model rewrite: user rules → built-in normalization → pass-through.
 * Call once at handler entry, before any model lookup or policy.
 */
export function rewriteModel(modelId: string): ModelRewriteResult {
  // 1. User-configured rules (first match wins)
  const userRules = configStore.getModelRewrites()
  if (userRules.length > 0) {
    for (const rule of userRules) {
      if (matchesGlob(rule.from, modelId)) {
        const target = normalizeToKnownModel(rule.to) ?? rule.to
        return { originalModel: modelId, model: target, reason: 'CONFIG_REWRITE' }
      }
    }
  }

  // 2. Built-in normalization (dash/dot equivalence)
  const normalized = normalizeToKnownModel(modelId)
  if (normalized && normalized !== modelId) {
    return { originalModel: modelId, model: normalized, reason: 'AUTO_CORRECT' }
  }

  // 3. M365 upstream: map unadvertised families onto the catalog before model
  // selection, so the request never falls through to an unsupported strategy.
  if (normalized === undefined && authStore.upstream === 'm365') {
    const mapped = m365FallbackFor(modelId, modelCache.getModelIds())
    if (mapped) {
      return { originalModel: modelId, model: mapped, reason: 'AUTO_CORRECT' }
    }
  }

  // 4. Pass-through
  return { originalModel: modelId, model: modelId }
}

/**
 * Apply model rewrite to a mutable model field and log if changed.
 * Returns the rewrite result for downstream use.
 */
export function applyModelRewrite(payload: { model: string }): ModelRewriteResult {
  const result = rewriteModel(payload.model)
  if (result.model !== result.originalModel) {
    consola.debug(`Model rewritten: ${result.originalModel} ~> ${result.model}`)
    payload.model = result.model
  }
  return result
}

// ── Built-in normalization ──

/**
 * Resolve a model ID against Copilot's cached model list using
 * dash/dot equivalence. Returns the canonical ID if found.
 */
function normalizeToKnownModel(modelId: string): string | undefined {
  return modelCache.findByNormalizedId(modelId)
}

// ── Glob matching ──

const GLOB_SPECIAL_RE = /[.+^${}()|[\]\\]/g
const GLOB_STAR_RE = /\*/g
const GLOB_REGEX_CACHE_LIMIT = 256
const globRegexCache = new Map<string, RegExp>()

export function matchesGlob(pattern: string, value: string): boolean {
  if (!pattern.includes('*')) {
    return pattern === value
  }
  let regex = globRegexCache.get(pattern)
  if (!regex) {
    regex = new RegExp(
      `^${pattern.replace(GLOB_SPECIAL_RE, '\\$&').replace(GLOB_STAR_RE, '.*')}$`,
    )
    if (globRegexCache.size >= GLOB_REGEX_CACHE_LIMIT) {
      globRegexCache.clear()
    }
    globRegexCache.set(pattern, regex)
  }
  return regex.test(value)
}
