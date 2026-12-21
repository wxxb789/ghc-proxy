import type { PipelineRecovery, SimplePayload } from './helpers/pipeline-internals'

import { describe, expect, test } from 'bun:test'
import consola from 'consola'

import {
  FallbackCooldownError,
  LocalModelCooldownError,
  TerminalUpstreamRecoveryError,
  UpstreamRequestQueue,
} from '~/clients/upstream-queue'
import { StrategyRegistry } from '~/dispatch'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import { runStrategy } from '~/lib/execution-strategy'
import { runPipeline } from '~/pipeline/runner'
import { authStore, modelCache, runtimeStore } from '~/state'
import { buildModel, buildModelsResponse } from './helpers'
import {
  acceptFallbackTarget,
  makeOverloadError,
  makeParams,
  makeSingleRegistry,
  observeRequest,
  parseChatTestRequest,
  usePipelineTestHarness,
} from './helpers/pipeline-internals'

function configureFallback(fallbacks: Record<string, string> = { source: 'target' }, extraModels: string[] = []) {
  getCachedConfig().overloadFallbacks = fallbacks
  modelCache.cacheModels(buildModelsResponse(
    buildModel('source'),
    buildModel('target'),
    ...extraModels.map(id => buildModel(id)),
  ))
}

describe('runPipeline overload fallback', () => {
  usePipelineTestHarness()

  test('rebuilds one exact fallback attempt from pristine post-ingest input', async () => {
    configureFallback({ source: 'target' }, ['wrong-target'])
    getCachedConfig().modelRewrites = [{ from: 'target', to: 'wrong-target' }]

    const attempts: SimplePayload[] = []
    const registry = makeSingleRegistry<{ payload: SimplePayload, recovery: PipelineRecovery }>(async ({ payload, recovery }) => {
      attempts.push(structuredClone(payload))
      if (attempts.length === 1) {
        recovery.sourceModel = 'source'
        recovery.retryCount = 1
        throw makeOverloadError(recovery)
      }
      return { kind: 'json', data: { model: 'source', ok: true } }
    }, 'fallback-test')

    const observed = observeRequest()
    const { result } = await runPipeline<SimplePayload, { payload: SimplePayload, recovery: PipelineRecovery }>(
      makeParams({ model: 'source', messages: [{ role: 'user', content: 'original' }] }),
      {
        parse: parseChatTestRequest,
        strategyEffect: () => 'strategy.chat_completions',
        checkFallbackTarget: acceptFallbackTarget,
        strategyRegistry: registry,
        afterTransform({ payload }) {
          payload.messages[0]!.content += '|prepared'
        },
        buildStrategyContext: ({ payload, recovery }) => ({ payload, recovery }),
      },
    )

    expect(attempts.map(a => a.model)).toEqual(['source', 'target'])
    expect(attempts.map(a => a.messages[0]!.content)).toEqual(['original|prepared', 'original|prepared'])
    expect(observed()?.modelTransforms.at(-1)).toEqual({ tag: 'OVERLOAD_FALLBACK', from: 'source', to: 'target' })
    expect(result).toEqual({ kind: 'json', data: { model: 'target', ok: true } })
  })

  test('shares one absolute upstream timeout across source and fallback attempts', async () => {
    authStore.upstreamTimeoutSeconds = 60
    configureFallback()

    interface Context {
      model: string
      recovery: PipelineRecovery
      upstreamSignal: Parameters<typeof runStrategy>[1] & { deadlineMonotonicMs: number | null }
    }
    const deadlines: Array<number | null> = []
    let attempts = 0
    const registry = makeSingleRegistry<Context>(async ({ model, recovery, upstreamSignal }) => {
      deadlines.push(upstreamSignal.deadlineMonotonicMs)
      attempts++
      return runStrategy({
        execute: async () => {
          if (attempts === 1) {
            recovery.sourceModel = 'source'
            throw makeOverloadError(recovery)
          }
          return { model }
        },
        isStream: (_r): _r is { model: string } & AsyncIterable<never> => false,
        translateResult: r => r,
        translateStreamChunk: () => null,
      }, upstreamSignal)
    }, 'shared-timeout-test')

    const { result } = await runPipeline<SimplePayload, Context>(makeParams(), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      buildStrategyContext: ({ payload, recovery, upstreamSignal }) => ({ model: payload.model, recovery, upstreamSignal }),
    })

    expect(deadlines).toHaveLength(2)
    expect(deadlines[0]).toBe(deadlines[1])
    expect(result).toEqual({ kind: 'json', data: { model: 'target' } })
  })

  test('does not fetch the fallback target after the shared upstream deadline expires', async () => {
    authStore.upstreamTimeoutSeconds = 0.001
    configureFallback()

    const queue = new UpstreamRequestQueue({ concurrency: 1, maxRetries: 0 })
    let sourceError: TerminalUpstreamRecoveryError | undefined
    let fallbackAttempts = 0
    let targetFetches = 0
    interface Context {
      model: string
      recovery: PipelineRecovery
      upstreamSignal: Parameters<typeof runStrategy>[1]
    }
    const registry = makeSingleRegistry<Context>(async ({ model, recovery, upstreamSignal }) => {
      if (model === 'source') {
        // Wait for the real 1ms upstream timeout signal to expire.
        await new Promise<void>(resolve => upstreamSignal.signal.addEventListener('abort', () => resolve(), { once: true }))
        recovery.sourceModel = 'source'
        sourceError = makeOverloadError(recovery)
        throw sourceError
      }
      fallbackAttempts++
      await queue.dispatch(() => {
        targetFetches++
        return Promise.resolve(Response.json({ ok: true }))
      }, { url: 'https://api.githubcopilot.com/chat/completions', effectiveModel: 'target', fallbackAttempt: true, recovery }, upstreamSignal.signal)
      throw new Error('unreachable')
    }, 'expired-fallback-deadline')

    const thrown = await runPipeline<SimplePayload, Context>(makeParams(), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      buildStrategyContext: ({ payload, recovery, upstreamSignal }) => ({ model: payload.model, recovery, upstreamSignal }),
    }).then(() => undefined, error => error)

    expect(thrown).toBe(sourceError)
    expect(fallbackAttempts).toBe(1)
    expect(targetFetches).toBe(0)
    expect(sourceError?.status).toBe(529)
    expect(sourceError?.recovery.fallbackFetchStarted).toBeFalse()
  })

  test('does not fallback for an unconfigured or non-529 terminal outcome', async () => {
    for (const scenario of [{ name: 'unconfigured 529', status: 529, configured: false }, { name: 'configured 429', status: 429, configured: true }] as const) {
      getCachedConfig().overloadFallbacks = scenario.configured ? { source: 'target' } : undefined
      modelCache.cacheModels(buildModelsResponse(buildModel('source'), buildModel('target')))
      let attempts = 0
      const registry = makeSingleRegistry<{ payload: SimplePayload, recovery: PipelineRecovery }>(async ({ recovery }) => {
        attempts++
        recovery.sourceModel = 'source'
        throw new TerminalUpstreamRecoveryError(
          new HTTPError(scenario.status, { error: { message: scenario.name, type: 'overloaded_error' } }),
          recovery,
        )
      }, 'terminal-test')

      await expect(runPipeline<SimplePayload, { payload: SimplePayload, recovery: PipelineRecovery }>(makeParams(), {
        parse: parseChatTestRequest,
        strategyEffect: () => 'strategy.chat_completions',
        checkFallbackTarget: acceptFallbackTarget,
        strategyRegistry: registry,
        buildStrategyContext: ({ payload, recovery }) => ({ payload, recovery }),
      })).rejects.toMatchObject({ status: scenario.status })
      expect(attempts).toBe(1)
    }
  })

  test('uses a valid local-cooldown handoff without resuming the source', async () => {
    configureFallback()
    let attempts = 0
    const registry = makeSingleRegistry<{ payload: SimplePayload, recovery: PipelineRecovery }>(async ({ recovery }) => {
      attempts++
      if (attempts === 1) {
        recovery.sourceModel = 'source'
        throw new LocalModelCooldownError(recovery, '3')
      }
      return { kind: 'json', data: { model: 'target' } }
    }, 'local-cooldown-test')

    const { result } = await runPipeline<SimplePayload, { payload: SimplePayload, recovery: PipelineRecovery }>(makeParams(), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      buildStrategyContext: ({ payload, recovery }) => ({ payload, recovery }),
    })

    expect(result).toEqual({ kind: 'json', data: { model: 'target' } })
    expect(attempts).toBe(2)
  })

  test('surfaces the target error without retrying or chaining fallback', async () => {
    configureFallback({ source: 'target', target: 'third' }, ['third'])
    const targetError = new HTTPError(429, { error: { message: 'target limited', type: 'rate_limit_error' } })
    const queue = new UpstreamRequestQueue({ concurrency: 1, maxRetries: 0 })
    let targetFetches = 0
    let attempts = 0
    const registry = makeSingleRegistry<{ payload: SimplePayload, recovery: PipelineRecovery }>(async ({ recovery }) => {
      attempts++
      if (attempts === 1) {
        recovery.sourceModel = 'source'
        throw makeOverloadError(recovery)
      }
      await queue.dispatch(async () => {
        targetFetches++
        throw targetError
      }, { url: 'https://api.githubcopilot.com/chat/completions', effectiveModel: 'target', fallbackAttempt: true, recovery })
      throw new Error('unreachable')
    }, 'target-failure-test')

    await expect(runPipeline<SimplePayload, { payload: SimplePayload, recovery: PipelineRecovery }>(makeParams(), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      buildStrategyContext: ({ payload, recovery }) => ({ payload, recovery }),
    })).rejects.toBe(targetError)
    expect(attempts).toBe(2)
    expect(targetFetches).toBe(1)
  })

  test('preserves the source error when target execution fails before fetch', async () => {
    configureFallback()
    const sourceError = makeOverloadError({ requestId: 'pre-fetch-failure', retryCount: 1, sourceModel: 'source' }, 'source overloaded', { 'retry-after': '3' })
    let attempts = 0
    const registry = makeSingleRegistry<{ payload: SimplePayload, recovery: PipelineRecovery }>(async () => {
      attempts++
      if (attempts === 1)
        throw sourceError
      throw new HTTPError(400, { error: { message: 'target translation rejected', type: 'translation_error' } })
    }, 'pre-fetch-failure-test')

    await expect(runPipeline<SimplePayload, { payload: SimplePayload, recovery: PipelineRecovery }>(makeParams(), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      buildStrategyContext: ({ payload, recovery }) => ({ payload, recovery }),
    })).rejects.toBe(sourceError)
    expect(attempts).toBe(2)
    expect(sourceError.recovery.fallbackFetchStarted).toBeFalse()
  })

  test('keeps source observability when fallback execution fails before target fetch', async () => {
    configureFallback()
    observeRequest('source')
    const sourceError = makeOverloadError({ requestId: 'internal-request-id', retryCount: 1, sourceModel: 'source' })
    const registry = new StrategyRegistry<{ recovery: PipelineRecovery }>()
    registry.register({
      name: 'source-strategy',
      canHandle: m => m?.id === 'source',
      execute: async () => {
        throw sourceError
      },
    })
    registry.register({
      name: 'target-strategy',
      canHandle: () => true,
      execute: async () => {
        throw new HTTPError(400, { error: { message: 'target translation rejected', type: 'translation_error' } })
      },
    })

    await expect(runPipeline(makeParams(), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      afterTransform({ selectedModel }) {
        if (selectedModel?.id === 'target')
          runtimeStore.requests.recordEffect('internal-request-id', 'chat.max_tokens_defaulted')
      },
      buildStrategyContext: ({ recovery }) => ({ recovery }),
    })).rejects.toBe(sourceError)

    expect(runtimeStore.requests.snapshot()).toMatchObject({
      active: [{ requestedModel: 'source', effectiveModel: 'source', selectedStrategy: 'source-strategy', modelTransforms: [], effects: [] }],
      effectCounts: {},
    })
  })

  test('commits fallback observability once the target fetch starts', async () => {
    configureFallback()
    observeRequest('source')
    const targetError = new Error('target fetch failed')
    const fetchStarted = Promise.withResolvers<void>()
    const fetchRelease = Promise.withResolvers<void>()
    const queue = new UpstreamRequestQueue({ concurrency: 1, maxRetries: 0 })
    interface Context {
      model: string
      recovery: PipelineRecovery
      upstreamSignal: Parameters<typeof runStrategy>[1]
    }
    const registry = new StrategyRegistry<Context>()
    registry.register({
      name: 'source-strategy',
      canHandle: m => m?.id === 'source',
      execute: async ({ recovery }) => {
        recovery.sourceModel = 'source'
        throw makeOverloadError(recovery)
      },
    })
    registry.register({
      name: 'target-strategy',
      canHandle: () => true,
      execute: async ({ recovery, upstreamSignal }) => {
        await queue.dispatch(async () => {
          fetchStarted.resolve()
          await fetchRelease.promise
          throw targetError
        }, { url: 'https://example.invalid/chat/completions', effectiveModel: 'target', fallbackAttempt: true, recovery }, upstreamSignal.signal)
        throw new Error('unreachable')
      },
    })

    const pending = runPipeline<SimplePayload, Context>(makeParams(), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      afterTransform({ selectedModel }) {
        if (selectedModel?.id === 'target')
          runtimeStore.requests.recordEffect('internal-request-id', 'chat.max_tokens_defaulted')
      },
      buildStrategyContext: ({ payload, recovery, upstreamSignal }) => ({ model: payload.model, recovery, upstreamSignal }),
    })

    await fetchStarted.promise
    const activeSnapshot = runtimeStore.requests.snapshot()
    fetchRelease.resolve()
    await expect(pending).rejects.toBe(targetError)

    const expectedSnapshot = {
      active: [{
        effectiveModel: 'target',
        selectedStrategy: 'target-strategy',
        modelTransforms: [{ tag: 'OVERLOAD_FALLBACK', from: 'source', to: 'target' }],
        effects: [{ id: 'chat.max_tokens_defaulted', count: 1 }, { id: 'model.overload_fallback', count: 1 }],
      }],
      effectCounts: { 'chat.max_tokens_defaulted': 1, 'model.overload_fallback': 1 },
    }
    expect(activeSnapshot).toMatchObject(expectedSnapshot)
    expect(runtimeStore.requests.snapshot()).toMatchObject(expectedSnapshot)
  })

  test('cleans the fallback upstream signal when target preflight rejects', async () => {
    configureFallback()
    const listeners = new Set<unknown>()
    const clientSignal = {
      aborted: false,
      addEventListener(_type: string, listener: unknown) { listeners.add(listener) },
      removeEventListener(_type: string, listener: unknown) { listeners.delete(listener) },
      throwIfAborted() {},
    } as unknown as AbortSignal
    const sourceError = makeOverloadError({ requestId: 'preflight-cleanup', retryCount: 1, sourceModel: 'source' })

    interface Context {
      model: string
      upstreamSignal: Parameters<typeof runStrategy>[1]
    }
    const registry = new StrategyRegistry<Context>()
    registry.register({
      name: 'source',
      canHandle: m => m?.id === 'source',
      execute: ({ upstreamSignal }) => runStrategy({
        execute: async () => { throw sourceError },
        isStream: (_r): _r is never => false,
        translateResult: r => r,
        translateStreamChunk: () => null,
      }, upstreamSignal),
    })
    registry.register({
      name: 'target-preflight',
      canHandle: () => true,
      execute: async () => { throw new HTTPError(400, { error: { message: 'target translation rejected', type: 'translation_error' } }) },
    })

    await expect(runPipeline<SimplePayload, Context>(makeParams(undefined, { signal: clientSignal }), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      buildStrategyContext: ({ payload, upstreamSignal }) => ({ model: payload.model, upstreamSignal }),
    })).rejects.toBe(sourceError)
    expect(listeners.size).toBe(0)
  })

  test('fallback events render concise selection and result lines', async () => {
    const originalWarn = consola.warn
    const events: string[] = []
    consola.warn = ((message: unknown) => {
      if (typeof message === 'string' && message.startsWith('Upstream '))
        events.push(message)
    }) as unknown as typeof consola.warn

    configureFallback()
    try {
      for (const outcome of ['succeeded', 'pre-fetch-failed', 'target-cooldown', 'target-failed'] as const) {
        events.length = 0
        const queue = new UpstreamRequestQueue({ concurrency: 2, maxRetries: 0 })
        let sourceError: TerminalUpstreamRecoveryError | undefined
        const targetError = new HTTPError(429, { error: { message: 'target limited', type: 'rate_limit_error' } })

        interface Context {
          model: string
          recovery: PipelineRecovery
          upstreamSignal: Parameters<typeof runStrategy>[1]
        }
        const registry = makeSingleRegistry<Context>(async ({ model, recovery, upstreamSignal }) => {
          if (model === 'source') {
            const queued = await queue.dispatch(
              () => Promise.resolve(new Response('overloaded', { status: 529 })),
              { url: 'https://api.githubcopilot.com/chat/completions', effectiveModel: 'source', retryable: 'capacity', recovery },
              upstreamSignal.signal,
            )
            queued.release()
            sourceError = makeOverloadError(recovery)
            throw sourceError
          }
          if (outcome === 'succeeded') {
            upstreamSignal.cleanup()
            return { kind: 'json', data: { model: 'target' } }
          }
          if (outcome === 'pre-fetch-failed')
            throw new HTTPError(400, { error: { message: 'target rejected', type: 'translation_error' } })
          if (outcome === 'target-cooldown')
            throw new FallbackCooldownError({ scope: 'model', effectiveModel: 'target', notBeforeMonotonicMs: performance.now() + 1_000 })

          await queue.dispatch(async () => {
            throw targetError
          }, {
            url: 'https://api.githubcopilot.com/chat/completions',
            effectiveModel: 'target',
            fallbackAttempt: true,
            recovery,
          }, upstreamSignal.signal)
          throw new Error('unreachable')
        }, `fallback-log-${outcome}`)

        const thrown = await runPipeline<SimplePayload, Context>(makeParams(), {
          parse: parseChatTestRequest,
          strategyEffect: () => 'strategy.chat_completions',
          checkFallbackTarget: acceptFallbackTarget,
          strategyRegistry: registry,
          buildStrategyContext: ({ payload, recovery, upstreamSignal }) => ({ model: payload.model, recovery, upstreamSignal }),
        }).then(() => undefined, error => error)

        expect(thrown).toBe(outcome === 'succeeded' ? undefined : outcome === 'target-failed' ? targetError : sourceError)
        const fallbackEvents = events.filter(e => e.includes('model=target'))
        expect(fallbackEvents).toHaveLength(2)
        expect(fallbackEvents[0]).toContain(' selected ')
        expect(fallbackEvents[1]).toContain(` ${outcome} `)
        for (const event of fallbackEvents) {
          expect(event).not.toContain('\n')
          expect(event).not.toContain('{')
          expect(event).toContain('rid=')
        }
      }
    }
    finally {
      consola.warn = originalWarn
    }
  })

  test('asks the endpoint about the target with the pristine post-ingest payload', async () => {
    const originalWarn = consola.warn
    const events: string[] = []
    consola.warn = ((message: unknown) => {
      if (typeof message === 'string' && message.startsWith('Upstream '))
        events.push(message)
    }) as unknown as typeof consola.warn
    configureFallback()

    const sourceError = new HTTPError(529, { error: { message: 'source overloaded', type: 'overloaded_error' } })
    const checks: Array<{ payload: SimplePayload, target: string }> = []
    let attempts = 0
    const registry = makeSingleRegistry<{ recovery: PipelineRecovery }>(async ({ recovery }) => {
      attempts++
      recovery.sourceModel = 'source'
      throw new TerminalUpstreamRecoveryError(sourceError, recovery)
    }, 'eligibility-test')

    try {
      await expect(runPipeline<SimplePayload, { recovery: PipelineRecovery }>(
        makeParams({ model: 'source', messages: [{ role: 'user', content: 'ingested' }] }),
        {
          parse: parseChatTestRequest,
          strategyEffect: () => 'strategy.chat_completions',
          strategyRegistry: registry,
          afterIngest: ({ payload }) => ({ ...payload, messages: [{ role: 'user', content: 'replaced' }] }),
          afterTransform({ payload }) { payload.messages[0]!.content += '|prepared' },
          checkFallbackTarget(payload, target) {
            checks.push({ payload: structuredClone(payload), target: target.id })
            return { ok: false, reason: 'endpoint-rejected' }
          },
          buildStrategyContext: ({ recovery }) => ({ recovery }),
        },
      )).rejects.toMatchObject({ status: 529, body: sourceError.body })

      expect(attempts).toBe(1)
      expect(checks).toEqual([{ payload: { model: 'source', messages: [{ role: 'user', content: 'replaced' }] }, target: 'target' }])
      expect(events).toHaveLength(1)
      expect(events[0]).toContain(' endpoint-rejected ')
      expect(events[0]).toContain('model=source')
    }
    finally {
      consola.warn = originalWarn
    }
  })

  test('does not execute fallback after caller aborts during target preparation', async () => {
    configureFallback()
    const controller = new AbortController()
    let attempts = 0
    let transforms = 0
    const registry = makeSingleRegistry<{ payload: SimplePayload, recovery: PipelineRecovery }>(async ({ recovery }) => {
      attempts++
      recovery.sourceModel = 'source'
      throw makeOverloadError(recovery)
    }, 'abort-during-prepare-test')

    await expect(runPipeline<SimplePayload, { payload: SimplePayload, recovery: PipelineRecovery }>(makeParams(undefined, { signal: controller.signal }), {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: registry,
      afterTransform() {
        transforms++
        if (transforms === 2)
          controller.abort('caller gone')
      },
      buildStrategyContext: ({ payload, recovery }) => ({ payload, recovery }),
    })).rejects.toBe('caller gone')
    expect(attempts).toBe(1)
  })
})
