import type { ModelMappingInfo } from '~/lib/request-logger'
import type { AnthropicMessagesPayload } from '~/types/anthropic'

import process from 'node:process'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import consola from 'consola'

import { getCachedConfig } from '~/lib/config'
import { DEFAULT_FALLBACKS, getModelFallbackConfig, resolveModel } from '~/lib/model-resolver'
import { appendModelStepInPlace, getEffectiveModel, logRequest } from '~/lib/request-logger'
import { rewriteModel } from '~/pipeline/model-rewrite'
import { applyMessagesModelPolicy, isCompactRequest } from '~/slices/messages/compact-policy'
import { modelCache } from '~/state'

import { buildModel, buildModelsResponse, clearConfig } from './helpers'

// ── resolveModel — pure fallback resolution (no shared state) ──

describe('resolveModel', () => {
  const defaultConfig = {
    claudeOpus: 'claude-opus-4.5',
    claudeSonnet: 'claude-sonnet-4.5',
    claudeHaiku: 'claude-haiku-4.5',
  }

  const knownModels = new Set(['claude-opus-4.5', 'claude-opus-4-preview'])

  test('"claude-opus-4.5" in knownModels → returns "claude-opus-4.5"', () => {
    expect(resolveModel('claude-opus-4.5', knownModels, defaultConfig)).toBe(
      'claude-opus-4.5',
    )
  })

  test('"claude-opus-4-20250514" NOT in knownModels → returns "claude-opus-4.5"', () => {
    expect(
      resolveModel('claude-opus-4-20250514', knownModels, defaultConfig),
    ).toBe('claude-opus-4.5')
  })

  test('"claude-sonnet-4-20250514" NOT in knownModels → returns "claude-sonnet-4.5"', () => {
    expect(
      resolveModel('claude-sonnet-4-20250514', knownModels, defaultConfig),
    ).toBe('claude-sonnet-4.5')
  })

  test('"claude-haiku-4-20250514" NOT in knownModels → returns "claude-haiku-4.5"', () => {
    expect(
      resolveModel('claude-haiku-4-20250514', knownModels, defaultConfig),
    ).toBe('claude-haiku-4.5')
  })

  test('"gpt-4o" NOT in knownModels → returns "gpt-4o"', () => {
    expect(resolveModel('gpt-4o', knownModels, defaultConfig)).toBe('gpt-4o')
  })

  test('knownModels undefined + "claude-opus-4-6" → returns "claude-opus-4.5"', () => {
    expect(resolveModel('claude-opus-4-6', undefined, defaultConfig)).toBe(
      'claude-opus-4.5',
    )
  })

  test('knownModels undefined + "some-random-model" → returns "some-random-model"', () => {
    expect(resolveModel('some-random-model', undefined, defaultConfig)).toBe(
      'some-random-model',
    )
  })

  test('config { claudeOpus: "custom-opus" } + "claude-opus-4-6" → returns "custom-opus"', () => {
    const customConfig = { ...defaultConfig, claudeOpus: 'custom-opus' }
    expect(resolveModel('claude-opus-4-6', knownModels, customConfig)).toBe(
      'custom-opus',
    )
  })

  test('"claude-opus-4-preview" IS in knownModels → returns "claude-opus-4-preview"', () => {
    expect(
      resolveModel('claude-opus-4-preview', knownModels, defaultConfig),
    ).toBe('claude-opus-4-preview')
  })
})

const FALLBACK_FAMILIES: Array<{
  family: 'opus' | 'sonnet' | 'haiku'
  key: keyof typeof DEFAULT_FALLBACKS
  envVar: string
  current: string
  legacy: string
  older: string
}> = [
  { family: 'opus', key: 'claudeOpus', envVar: 'MODEL_FALLBACK_CLAUDE_OPUS', current: 'claude-opus-5.5', legacy: 'claude-opus-5', older: 'claude-opus-4.8' },
  { family: 'sonnet', key: 'claudeSonnet', envVar: 'MODEL_FALLBACK_CLAUDE_SONNET', current: 'claude-sonnet-5.5', legacy: 'claude-sonnet-5', older: 'claude-sonnet-4.6' },
  { family: 'haiku', key: 'claudeHaiku', envVar: 'MODEL_FALLBACK_CLAUDE_HAIKU', current: 'claude-haiku-5.5', legacy: 'claude-haiku-4.5', older: 'claude-haiku-4' },
]

describe.each(FALLBACK_FAMILIES)('getModelFallbackConfig ($family)', ({ family, key, envVar, current, legacy, older }) => {
  let originalOverride: string | undefined

  beforeEach(() => {
    originalOverride = process.env[envVar]
    delete process.env[envVar]
    clearConfig()
  })

  afterEach(() => {
    clearConfig()
    if (originalOverride === undefined) {
      delete process.env[envVar]
    }
    else {
      process.env[envVar] = originalOverride
    }
  })

  test('uses the family fallback even when only the previous default is advertised', () => {
    const knownModelIds = new Set([legacy])
    const fallbackConfig = getModelFallbackConfig(knownModelIds)
    const expected = family === 'opus' ? current : legacy

    expect(fallbackConfig[key]).toBe(expected)
    expect(resolveModel(`claude-${family}-unadvertised`, knownModelIds, fallbackConfig)).toBe(expected)
    expect(resolveModel(legacy, knownModelIds, fallbackConfig)).toBe(legacy)
  })

  test('keeps the built-in default when cache IDs are absent or advertise neither default', () => {
    expect(getModelFallbackConfig()[key]).toBe(current)
    expect(getModelFallbackConfig(new Set([older]))[key]).toBe(current)
  })

  test('keeps 5.5 when it is advertised alongside the legacy default', () => {
    expect(getModelFallbackConfig(new Set([legacy, current]))[key]).toBe(current)
  })

  test('honors an explicit config fallback', () => {
    getCachedConfig().modelFallback = { [key]: older }

    expect(getModelFallbackConfig(new Set([legacy]))[key]).toBe(older)
  })

  test('prefers an explicit environment fallback over config', () => {
    process.env[envVar] = legacy
    getCachedConfig().modelFallback = { [key]: older }

    expect(getModelFallbackConfig(new Set([current]))[key]).toBe(legacy)
  })
})

describe('DEFAULT_FALLBACKS', () => {
  test.each(FALLBACK_FAMILIES)('unknown $family models fall back to the 5.5 model by default', ({ family, key, current }) => {
    expect(DEFAULT_FALLBACKS[key]).toBe(current)
    expect(resolveModel(`claude-${family}-unadvertised`, new Set(), DEFAULT_FALLBACKS)).toBe(current)
  })

  test('all three tiers are defined with non-empty model IDs', () => {
    expect(DEFAULT_FALLBACKS.claudeOpus).toBeString()
    expect(DEFAULT_FALLBACKS.claudeSonnet).toBeString()
    expect(DEFAULT_FALLBACKS.claudeHaiku).toBeString()
    expect(DEFAULT_FALLBACKS.claudeOpus.length).toBeGreaterThan(0)
    expect(DEFAULT_FALLBACKS.claudeSonnet.length).toBeGreaterThan(0)
    expect(DEFAULT_FALLBACKS.claudeHaiku.length).toBeGreaterThan(0)
  })

  test('each tier maps to the correct model family prefix', () => {
    expect(DEFAULT_FALLBACKS.claudeOpus).toStartWith('claude-opus-')
    expect(DEFAULT_FALLBACKS.claudeSonnet).toStartWith('claude-sonnet-')
    expect(DEFAULT_FALLBACKS.claudeHaiku).toStartWith('claude-haiku-')
  })
})

// ── rewriteModel — model cache + config-rule driven (scoped state) ──

describe('rewriteModel', () => {
  let originalModels: ReturnType<typeof modelCache.getModels>

  function setModelRewrites(rules: Array<{ from: string, to: string }>) {
    const config = getCachedConfig() as Record<string, unknown>
    config.modelRewrites = rules
  }

  beforeEach(() => {
    originalModels = modelCache.getModels()
    modelCache.cacheModels(buildModelsResponse(
      buildModel('claude-opus-4.6'),
      buildModel('claude-opus-4.7'),
      buildModel('claude-sonnet-4.5'),
    ))
    clearConfig()
  })

  afterEach(() => {
    if (originalModels !== undefined) {
      modelCache.cacheModels(originalModels)
    }
    else {
      modelCache.clearModels()
    }
    clearConfig()
  })

  describe('normalization', () => {
    test('exact match passes through unchanged', () => {
      const result = rewriteModel('claude-opus-4.6')
      expect(result.model).toBe('claude-opus-4.6')
      expect(result.originalModel).toBe('claude-opus-4.6')
      expect(result.model).toBe(result.originalModel)
    })

    test('normalizes dashes to dots when model exists', () => {
      const result = rewriteModel('claude-opus-4-6')
      expect(result.model).toBe('claude-opus-4.6')
      expect(result.originalModel).toBe('claude-opus-4-6')
      expect(result.model).not.toBe(result.originalModel)
    })

    test('normalizes dashes to dots for multi-segment version', () => {
      const result = rewriteModel('claude-opus-4-7')
      expect(result.model).toBe('claude-opus-4.7')
      expect(result.originalModel).toBe('claude-opus-4-7')
      expect(result.model).not.toBe(result.originalModel)
    })

    test('unknown model passes through unchanged', () => {
      const result = rewriteModel('gpt-5.4')
      expect(result.model).toBe('gpt-5.4')
      expect(result.originalModel).toBe('gpt-5.4')
      expect(result.model).toBe(result.originalModel)
    })

    test('no cached models — passes through unchanged', () => {
      modelCache.clearModels()
      const result = rewriteModel('claude-opus-4-6')
      expect(result.model).toBe('claude-opus-4-6')
      expect(result.model).toBe(result.originalModel)
    })
  })

  describe('user rules', () => {
    test('exact match user rule', () => {
      setModelRewrites([{ from: 'my-model', to: 'claude-opus-4.6' }])

      const result = rewriteModel('my-model')
      expect(result.model).toBe('claude-opus-4.6')
      expect(result.model).not.toBe(result.originalModel)
    })

    test('glob pattern user rule', () => {
      setModelRewrites([{ from: 'claude-opus-*', to: 'gpt-5.4' }])

      const result = rewriteModel('claude-opus-4.6')
      expect(result.model).toBe('gpt-5.4')
      expect(result.model).not.toBe(result.originalModel)
    })

    test('user rules take priority over built-in normalization', () => {
      setModelRewrites([{ from: 'claude-opus-4-6', to: 'custom-model' }])

      const result = rewriteModel('claude-opus-4-6')
      expect(result.model).toBe('custom-model')
      expect(result.model).not.toBe(result.originalModel)
    })

    test('first match wins', () => {
      setModelRewrites([
        { from: 'claude-opus-*', to: 'first-match' },
        { from: 'claude-opus-4.6', to: 'second-match' },
      ])

      const result = rewriteModel('claude-opus-4.6')
      expect(result.model).toBe('first-match')
      expect(result.model).not.toBe(result.originalModel)
    })

    test('non-matching user rules fall through to normalization', () => {
      setModelRewrites([{ from: 'gpt-*', to: 'something' }])

      const result = rewriteModel('claude-opus-4-6')
      expect(result.model).toBe('claude-opus-4.6')
      expect(result.model).not.toBe(result.originalModel)
    })

    test('normalizes user rule target with dash/dot equivalence', () => {
      setModelRewrites([{ from: 'my-model', to: 'claude-opus-4-7' }])

      const result = rewriteModel('my-model')
      expect(result.model).toBe('claude-opus-4.7')
      expect(result.originalModel).toBe('my-model')
    })

    test('preserves user rule target when not in models list', () => {
      setModelRewrites([{ from: 'my-model', to: 'unknown-model' }])

      const result = rewriteModel('my-model')
      expect(result.model).toBe('unknown-model')
      expect(result.originalModel).toBe('my-model')
    })
  })
})

// ── request model policy — compact detection + small-model routing ──

describe('request model policy', () => {
  let originalModels: ReturnType<typeof modelCache.getModels>

  function enableCompactRouting(smallModel: string) {
    const config = getCachedConfig() as Record<string, unknown>
    config.smallModel = smallModel
    config.compactUseSmallModel = true
  }

  function compactPayload(model: string): AnthropicMessagesPayload {
    return {
      model,
      max_tokens: 1024,
      system: 'You are a helpful AI assistant tasked with summarizing conversations for context.',
      messages: [{ role: 'user', content: 'Summarize the conversation so far.' }],
    } as AnthropicMessagesPayload
  }

  beforeEach(() => {
    originalModels = modelCache.getModels()
    modelCache.cacheModels(buildModelsResponse(
      buildModel('claude-opus-4.6'),
      buildModel('claude-opus-4.7'),
      buildModel('claude-sonnet-4.5'),
      buildModel('gpt-4.1-mini', { vendor: 'openai' }),
    ))
    clearConfig()
  })

  afterEach(() => {
    if (originalModels !== undefined) {
      modelCache.cacheModels(originalModels)
    }
    else {
      modelCache.clearModels()
    }
    clearConfig()
  })

  describe('isCompactRequest', () => {
    test('detects compact system prompt string', () => {
      const payload = compactPayload('claude-opus-4.6')
      expect(isCompactRequest(payload)).toBe(true)
    })

    test('rejects non-compact system prompt', () => {
      const payload = {
        model: 'claude-opus-4.6',
        max_tokens: 1024,
        system: 'You are a coding assistant.',
        messages: [{ role: 'user', content: 'Hello' }],
      } as AnthropicMessagesPayload
      expect(isCompactRequest(payload)).toBe(false)
    })
  })

  describe('applyMessagesModelPolicy — betaUpgraded', () => {
    test('skips compact routing when betaUpgraded is true', () => {
      enableCompactRouting('gpt-4.1-mini')

      const payload = compactPayload('claude-opus-4.7')
      const result = applyMessagesModelPolicy(payload, { betaUpgraded: true })

      expect(result.routedModel).toBe('claude-opus-4.7')
      expect(result.reason).toBeUndefined()
      expect(payload.model).toBe('claude-opus-4.7')
    })

    test('compact routing still works when betaUpgraded is false', () => {
      enableCompactRouting('gpt-4.1-mini')

      const payload = compactPayload('claude-opus-4.6')
      const result = applyMessagesModelPolicy(payload, { betaUpgraded: false })

      expect(result.routedModel).toBe('gpt-4.1-mini')
      expect(result.reason).toBe('compact')
    })

    test('compact routing works when no options provided', () => {
      enableCompactRouting('gpt-4.1-mini')

      const payload = compactPayload('claude-opus-4.6')
      const result = applyMessagesModelPolicy(payload)

      expect(result.routedModel).toBe('gpt-4.1-mini')
      expect(result.reason).toBe('compact')
    })
  })
})

// Built from a char code so the source carries no literal control character.
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[\\d+m`, 'g')

function stripAnsi(value: string): string {
  return value.replace(ANSI_RE, '')
}

const noopLog = Object.assign(() => {}, { raw: () => {} }) as unknown as typeof consola.warn

function captureLogLine(modelInfo?: ModelMappingInfo): string {
  const warn = spyOn(consola, 'warn').mockImplementation(noopLog)

  try {
    logRequest('POST', 'http://localhost/v1/messages', 400, '1ms', modelInfo)
    expect(warn).toHaveBeenCalledTimes(1)
    return stripAnsi(String(warn.mock.calls[0]?.[0]))
  }
  finally {
    warn.mockRestore()
  }
}

describe('access log severity', () => {
  test.each([
    { status: 200, level: 3, severity: undefined },
    { status: 302, level: 3, severity: undefined },
    { status: 200, level: 4, severity: 'debug' },
    { status: 400, level: 3, severity: 'warn' },
    { status: 500, level: 3, severity: 'error' },
  ])('status $status at level $level logs at $severity', ({ status, level, severity }) => {
    const originalLevel = consola.level
    const spies = {
      debug: spyOn(consola, 'debug').mockImplementation(noopLog),
      info: spyOn(consola, 'info').mockImplementation(noopLog),
      warn: spyOn(consola, 'warn').mockImplementation(noopLog),
      error: spyOn(consola, 'error').mockImplementation(noopLog),
    }
    const stdout = spyOn(console, 'log').mockImplementation(() => {})
    try {
      consola.level = level
      logRequest('GET', 'http://localhost/health', status, '1ms')
      expect(stdout).not.toHaveBeenCalled()
      for (const [name, spy] of Object.entries(spies)) {
        expect(spy).toHaveBeenCalledTimes(name === severity ? 1 : 0)
      }
    }
    finally {
      consola.level = originalLevel
      stdout.mockRestore()
      for (const spy of Object.values(spies))
        spy.mockRestore()
    }
  })
})

describe('model trace rendering', () => {
  test('renders no model segment when there is no mapping', () => {
    expect(captureLogLine()).not.toContain('model=')
  })

  test('renders no model segment for an empty mapping', () => {
    expect(captureLogLine({ steps: [] })).not.toContain('model=')
  })

  test('renders the original model alone when no steps ran', () => {
    const line = captureLogLine({ originalModel: 'claude-opus-4.6', steps: [] })

    expect(line).toContain('model=claude-opus-4.6')
    expect(line).not.toContain('->')
  })

  test('renders a single step as original -[TAG]-> target', () => {
    const line = captureLogLine({
      originalModel: 'claude-opus-4.6',
      steps: [{ tag: 'CONFIG_REWRITE', from: 'claude-opus-4.6', to: 'claude-opus-5' }],
    })

    expect(line).toContain('model=claude-opus-4.6 -[CONFIG_REWRITE]-> claude-opus-5')
  })

  test('renders every tag in a multi-step chain, in order', () => {
    const line = captureLogLine({
      originalModel: 'claude-opus-4.9',
      steps: [
        { tag: 'AUTO_CORRECT', from: 'claude-opus-4.9', to: 'claude-opus-4-9' },
        { tag: 'COMPACT', from: 'claude-opus-4-9', to: 'gpt-4.1-mini' },
        { tag: 'MODEL_RESOLVE', from: 'gpt-4.1-mini', to: 'gpt-4.1-mini-2025' },
      ],
    })

    expect(line).toContain(
      'model=claude-opus-4.9'
      + ' -[AUTO_CORRECT]-> claude-opus-4-9'
      + ' -[COMPACT]-> gpt-4.1-mini'
      + ' -[MODEL_RESOLVE]-> gpt-4.1-mini-2025',
    )
  })

  test('getEffectiveModel reports the last hop, or the original when no steps ran', () => {
    expect(getEffectiveModel({ originalModel: 'a', steps: [] })).toBe('a')
    expect(getEffectiveModel({
      originalModel: 'a',
      steps: [{ tag: 'CONFIG_REWRITE', from: 'a', to: 'b' }],
    })).toBe('b')
  })

  test('appendModelStepInPlace appends only when the model actually changed', () => {
    const info: ModelMappingInfo = { originalModel: 'a', steps: [] }

    appendModelStepInPlace(info, 'MODEL_RESOLVE', 'a')
    expect(info.steps).toHaveLength(0)

    appendModelStepInPlace(info, 'MODEL_RESOLVE', 'b')
    expect(info.steps).toEqual([{ tag: 'MODEL_RESOLVE', from: 'a', to: 'b' }])
  })
})
