import type { SimplePayload } from './helpers/pipeline-internals'
import type { StrategyEntry } from '~/dispatch'
import type { ExecutionResult } from '~/lib/execution-strategy'
import type { IngestContext, PipelineConfig, TransformContext } from '~/pipeline/runner'
import type { Model } from '~/types'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { MESSAGES_ENDPOINT, RESPONSES_ENDPOINT, supportsEndpoint } from '~/core/capabilities'
import { StrategyRegistry } from '~/dispatch'
import { getCachedConfig } from '~/lib/config'
import { runPipeline } from '~/pipeline/runner'
import { parseAnthropicMessagesPayload } from '~/slices/messages/schema'
import { modelCache, runtimeStore } from '~/state'
import { buildModel, buildModelsResponse, restoreStateSnapshot, saveStateSnapshot } from './helpers'
import {
  acceptFallbackTarget,
  makeConfig,
  makeParams,
  makeSingleRegistry,
  observeRequest,
  parseChatTestRequest,
  usePipelineTestHarness,
} from './helpers/pipeline-internals'

describe('StrategyRegistry', () => {
  function makeEntry<TCtx = unknown>(name: string, canHandle: (model: Model | undefined) => boolean): StrategyEntry<TCtx> {
    return { name, canHandle, execute: () => Promise.resolve({ kind: 'json', data: {} } as ExecutionResult) }
  }

  test('throws on empty registry', () => {
    expect(() => new StrategyRegistry().select(undefined)).toThrow('StrategyRegistry has no registered entries')
  })

  test.each([
    { name: 'single entry with canHandle returning true', predicates: [true], expectedIndex: 0 },
    { name: 'multi-entry priority — selects first matching', predicates: [false, true, true], expectedIndex: 1 },
    { name: 'falls back to last entry when none match', predicates: [false, false], expectedIndex: 1 },
  ])('$name', ({ predicates, expectedIndex }) => {
    const registry = new StrategyRegistry()
    const entries = predicates.map((flag, i) => makeEntry(`entry-${i}`, () => flag))
    for (const entry of entries) registry.register(entry)
    expect(registry.select(undefined)).toBe(entries[expectedIndex])
  })

  test.each([
    { name: 'canHandle receives model parameter correctly', model: buildModel('test-model-123') },
    { name: 'canHandle receives undefined when no model', model: undefined },
  ])('$name', ({ model }) => {
    const registry = new StrategyRegistry()
    let received: Model | undefined = buildModel('placeholder')
    registry.register(makeEntry('spy', (m) => {
      received = m
      return true
    }))
    registry.select(model)
    expect(received as Model | undefined).toBe(model)
  })
})

describe('messages defaultStrategyRegistry', () => {
  let snapshot = saveStateSnapshot()
  beforeEach(() => {
    snapshot = saveStateSnapshot()
  })
  afterEach(() => {
    restoreStateSnapshot(snapshot)
  })

  test.each([
    { name: 'selects native-messages for model with /v1/messages endpoint', model: buildModel('claude-sonnet-4', { supported_endpoints: ['/v1/messages'] }), expected: 'native-messages' },
    { name: 'selects responses-api for model with /responses endpoint', model: buildModel('claude-sonnet-4.5', { supported_endpoints: ['/responses'] }), expected: 'responses-api' },
    { name: 'selects chat-completions as fallback for model with no supported endpoints', model: buildModel('gpt-5.4'), expected: 'chat-completions' },
    { name: 'selects chat-completions when model is undefined', model: undefined, expected: 'chat-completions' },
    { name: 'native-messages takes priority over responses-api when both endpoints supported', model: buildModel('claude-sonnet-4', { supported_endpoints: ['/v1/messages', '/responses'] }), expected: 'native-messages' },
  ])('$name', async ({ model, expected }) => {
    const { defaultStrategyRegistry } = await import('~/slices/messages/strategy-registry')
    if (model)
      modelCache.cacheModels(buildModelsResponse(model))
    expect(defaultStrategyRegistry.select(model).name).toBe(expected)
  })
})

describe('runPipeline', () => {
  usePipelineTestHarness()

  test('basic pipeline flow returns json result', async () => {
    const expectedData = { response: 'hello' }
    const observed = observeRequest()
    const { result } = await runPipeline(
      makeParams({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'hi' }] }),
      makeConfig({ strategyRegistry: makeSingleRegistry(async () => ({ kind: 'json', data: expectedData }), 'json-strategy') }),
    )

    expect(result).toEqual({ kind: 'json', data: expectedData })
    expect(observed()?.requestedModel).toBe('claude-sonnet-4.5')
  })

  test('model rewrite is reflected in model mapping trace', async () => {
    getCachedConfig().modelRewrites = [{ from: 'old-model', to: 'new-model' }]
    modelCache.cacheModels(buildModelsResponse(buildModel('new-model')))
    const executedPayloads: SimplePayload[] = []
    const observed = observeRequest()

    await runPipeline(
      makeParams({ model: 'old-model', messages: [{ role: 'user', content: 'hi' }] }),
      makeConfig({
        strategyRegistry: makeSingleRegistry(async (ctx) => {
          executedPayloads.push(ctx.payload)
          return { kind: 'json', data: { ok: true } }
        }, 'capture-strategy'),
      }),
    )

    expect(observed()?.requestedModel).toBe('old-model')
    expect(observed()?.modelTransforms).toEqual([{ tag: 'CONFIG_REWRITE', from: 'old-model', to: 'new-model' }])
    expect(executedPayloads[0]?.model).toBe('new-model')
  })

  test('afterIngest hook is called with ingest result', async () => {
    const captured: IngestContext<SimplePayload>[] = []
    await runPipeline(
      makeParams({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'test' }] }),
      makeConfig({
        afterIngest: (ctx) => {
          captured.push(ctx)
          return ctx.payload
        },
      }),
    )

    expect(captured).toHaveLength(1)
    expect(captured[0]!.payload.model).toBe('claude-sonnet-4.5')
    expect(captured[0]!.payload.messages[0]?.content).toBe('test')
    expect(captured[0]!.headers).toBeInstanceOf(Headers)
  })

  test.each([
    {
      name: 'afterIngest returned payload replaces the payload for transform + dispatch',
      replace: true,
      expectedContent: 'REPLACED',
    },
    {
      name: 'afterIngest returning ctx.payload keeps the ingested payload (no-substitution case)',
      replace: false,
      expectedContent: 'original',
    },
  ])('$name', async ({ replace, expectedContent }) => {
    const executedPayloads: SimplePayload[] = []
    await runPipeline(
      makeParams({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'original' }] }),
      makeConfig({
        strategyRegistry: makeSingleRegistry(async (ctx) => {
          executedPayloads.push(ctx.payload)
          return { kind: 'json', data: { ok: true } }
        }),
        afterIngest: ({ payload }) => replace
          ? { model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'REPLACED' }] }
          : payload,
      }),
    )
    expect(executedPayloads[0]?.messages[0]?.content).toBe(expectedContent)
  })

  test('keeps the source payload in place when overload fallback is disabled', async () => {
    let ingestedPayload: SimplePayload | undefined
    let executedPayload: SimplePayload | undefined
    await runPipeline(
      makeParams({ model: 'source', messages: [{ role: 'user', content: 'large' }] }),
      makeConfig({
        strategyRegistry: makeSingleRegistry(async ({ payload }) => {
          executedPayload = payload
          return { kind: 'json', data: { ok: true } }
        }, 'identity-test'),
        afterIngest({ payload }) {
          ingestedPayload = payload
          return payload
        },
      }),
    )
    expect(executedPayload).toBe(ingestedPayload)
  })

  test('does not clone for an unrelated mapping on advertised Messages or Responses models', async () => {
    interface MessagesPayload {
      model: string
      max_tokens: number
      messages: Array<{ role: 'user', content: string }>
    }
    const originalClone = globalThis.structuredClone
    let cloneCalls = 0
    globalThis.structuredClone = ((value: unknown) => {
      cloneCalls++
      return originalClone(value)
    }) as typeof globalThis.structuredClone

    try {
      for (const endpoint of ['/v1/messages', '/responses'] as const) {
        cloneCalls = 0
        const sourceId = `source-${endpoint}`
        modelCache.cacheModels(buildModelsResponse(
          buildModel(sourceId, { supported_endpoints: [endpoint] }),
          buildModel('unrelated'),
          buildModel('target'),
        ))
        getCachedConfig().overloadFallbacks = { unrelated: 'target' }

        let ingestedPayload: MessagesPayload | undefined
        let executedPayload: MessagesPayload | undefined
        const registry = makeSingleRegistry<{ payload: MessagesPayload, cleanup: () => void }>(async ({ payload, cleanup }) => {
          executedPayload = payload
          cleanup()
          return { kind: 'json', data: { ok: true } }
        }, 'clone-count')

        await runPipeline<MessagesPayload, { payload: MessagesPayload, cleanup: () => void }>(
          {
            body: { model: sourceId, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
            signal: new AbortController().signal,
            headers: new Headers({ 'content-type': 'application/json' }),
            requestId: `unrelated-${endpoint}`,
          },
          {
            parse: body => ({ payload: parseAnthropicMessagesPayload(body) as unknown as MessagesPayload, meta: {} }),
            preservePristineWhen(baseSourceModel) {
              const model = modelCache.findById(baseSourceModel)
              return !model || (!supportsEndpoint(model, MESSAGES_ENDPOINT) && !supportsEndpoint(model, RESPONSES_ENDPOINT))
            },
            checkFallbackTarget: acceptFallbackTarget,
            strategyRegistry: registry,
            afterIngest({ payload }) {
              ingestedPayload = payload
              return payload
            },
            buildStrategyContext: ({ payload, upstreamSignal }) => ({ payload, cleanup: upstreamSignal.cleanup }),
          },
        )
        expect(cloneCalls).toBe(0)
        expect(executedPayload).toBe(ingestedPayload)
      }
    }
    finally {
      globalThis.structuredClone = originalClone
    }
  })

  test('afterTransform hook observes the resolved model', async () => {
    const captured: TransformContext<SimplePayload>[] = []
    getCachedConfig().modelRewrites = [{ from: 'claude-sonnet-4.5', to: 'claude-opus-4.6' }]
    modelCache.cacheModels(buildModelsResponse(buildModel('claude-opus-4.6')))

    await runPipeline(
      makeParams({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'test' }] }),
      makeConfig({
        afterTransform: (ctx) => {
          captured.push(ctx)
        },
      }),
    )

    expect(captured).toHaveLength(1)
    expect(captured[0]!.payload.model).toBe('claude-opus-4.6')
    expect(captured[0]!.selectedModel?.id).toBe('claude-opus-4.6')
  })

  test('afterTransform hook can mutate payload', async () => {
    const executedPayloads: SimplePayload[] = []
    await runPipeline(
      makeParams({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'original' }] }),
      makeConfig({
        strategyRegistry: makeSingleRegistry(async (ctx) => {
          executedPayloads.push(ctx.payload)
          return { kind: 'json', data: { ok: true } }
        }),
        afterTransform: (ctx) => {
          ctx.payload.messages = [{ role: 'user', content: 'mutated' }]
        },
      }),
    )
    expect(executedPayloads[0]!.messages[0]?.content).toBe('mutated')
  })

  test('keeps source mapping visible when source transform preflight rejects', async () => {
    getCachedConfig().modelRewrites = [{ from: 'requested', to: 'source' }]
    modelCache.cacheModels(buildModelsResponse(buildModel('source')))
    observeRequest('requested')
    const preflightError = new Error('source transform rejected')

    await expect(runPipeline(
      makeParams({ model: 'requested', messages: [{ role: 'user', content: 'hi' }] }),
      makeConfig({
        afterTransform: async () => {
          throw preflightError
        },
      }),
    )).rejects.toBe(preflightError)

    expect(runtimeStore.requests.snapshot()).toMatchObject({
      active: [{
        requestedModel: 'requested',
        effectiveModel: 'source',
        modelTransforms: [{ tag: 'CONFIG_REWRITE', from: 'requested', to: 'source' }],
        effects: [{ id: 'model.config_rewrite', count: 1 }],
      }],
      effectCounts: { 'model.config_rewrite': 1 },
    })
    expect(runtimeStore.requests.snapshot().active[0]?.selectedStrategy).toBeUndefined()
  })

  test('model mapping shows original model when no transforms apply', async () => {
    const observed = observeRequest()
    await runPipeline(makeParams({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'hi' }] }), makeConfig())
    expect(observed()?.requestedModel).toBe('claude-sonnet-4.5')
    expect(observed()?.modelTransforms).toHaveLength(0)
  })

  test('stream result kind is propagated', async () => {
    async function* fakeSSE() {
      yield { data: '{"event":"done"}' }
    }
    const { result } = await runPipeline(
      makeParams({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'hi' }] }),
      makeConfig({ strategyRegistry: makeSingleRegistry(async () => ({ kind: 'stream', generator: fakeSSE() }), 'stream-strategy') }),
    )
    expect(result.kind).toBe('stream')
  })

  test('buildStrategyContext receives all expected fields', async () => {
    let capturedCtx: Record<string, unknown> | undefined
    const params = makeParams({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'hi' }] })
    const config: PipelineConfig<SimplePayload, Record<string, unknown>> = {
      parse: parseChatTestRequest,
      checkFallbackTarget: acceptFallbackTarget,
      strategyRegistry: makeSingleRegistry(async () => ({ kind: 'json', data: {} }), 'spy-strategy'),
      buildStrategyContext: (ctx) => {
        capturedCtx = ctx as Record<string, unknown>
        return ctx
      },
    }

    await runPipeline(params, config)

    expect(capturedCtx).toBeDefined()
    for (const key of ['payload', 'meta', 'routeTarget', 'callContext', 'upstreamSignal', 'modelMapping'])
      expect(capturedCtx![key]).toBeDefined()
    expect(capturedCtx!.headers).toBeInstanceOf(Headers)
    expect(capturedCtx!.recovery).toEqual({ requestId: 'internal-request-id', callerSignal: params.signal, retryCount: 0 })
    expect(capturedCtx!.recovery).not.toHaveProperty('deadlineMonotonicMs')
  })

  test('keeps caller correlation separate from the internal recovery id', async () => {
    let capturedCtx: Record<string, unknown> | undefined
    const params = makeParams(
      { model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'hi' }] },
      { requestId: 'internal-unique-id', callerRequestId: 'caller-reused-id' },
    )
    await runPipeline(params, makeConfig({
      buildStrategyContext: (ctx) => {
        capturedCtx = ctx as Record<string, unknown>
        return { payload: ctx.payload }
      },
    }))

    expect(capturedCtx!.recovery).toEqual({
      requestId: 'internal-unique-id',
      callerRequestId: 'caller-reused-id',
      callerSignal: params.signal,
      retryCount: 0,
    })
  })
})
