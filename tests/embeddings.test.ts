import type { CapturedEmbeddingCall } from './helpers'
import type { RouteTarget } from '~/targets'
import type { EmbeddingResponse } from '~/types'

import { describe, expect, test } from 'bun:test'
import { isClientAbortError } from '~/lib/upstream-signal'
import { handleEmbeddingsCore } from '~/slices/embeddings/handler'
import { handleModelsCore } from '~/slices/models/handler'
import {
  handleCreateResponseInputTokensCore,
  handleDeleteResponseCore,
  handleListResponseInputItemsCore,
  handleRetrieveResponseCore,
} from '~/slices/responses/resource-handler'
import { modelCache } from '~/state'

import {
  buildModel,
  buildModelsResponse,
  createApp,
  mockEmbeddings,
} from './helpers'
import { createFakeRouteTarget, stubCurrentTarget, useRouteTestHarness } from './helpers/route-harness'

useRouteTestHarness()

describe('embeddings route', () => {
  test('normalizes string input to array before forwarding upstream', async () => {
    const app = createApp('embeddings')
    const calls: Array<CapturedEmbeddingCall> = []

    stubCurrentTarget({
      embeddings: mockEmbeddings({
        object: 'list',
        data: [{ object: 'embedding', embedding: [0.1, 0.2], index: 0 }],
        model: 'text-embedding-3-small',
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }, calls),
    })

    const response = await app.handle(new Request('http://localhost/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'hello',
      }),
    }))

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload.input).toEqual(['hello'])
  })

  test('preserves array input and optional embedding fields', async () => {
    const app = createApp('embeddings')
    const calls: Array<CapturedEmbeddingCall> = []

    stubCurrentTarget({
      embeddings: mockEmbeddings({
        object: 'list',
        data: [{ object: 'embedding', embedding: [0.1, 0.2], index: 0 }],
        model: 'text-embedding-3-small',
        usage: { prompt_tokens: 2, total_tokens: 2 },
      }, calls),
    })

    const response = await app.handle(new Request('http://localhost/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: ['hello', 'world'],
        dimensions: 256,
        encoding_format: 'float',
        user: 'user-123',
      }),
    }))

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.payload).toEqual({
      model: 'text-embedding-3-small',
      input: ['hello', 'world'],
      dimensions: 256,
      encoding_format: 'float',
      user: 'user-123',
    })
  })
})

describe('target injection for non-pipeline handlers', () => {
  test('handleEmbeddingsCore uses an injected target', async () => {
    const calls: Array<CapturedEmbeddingCall> = []
    const target = createFakeRouteTarget({
      embeddings: (payload) => {
        calls.push({ payload })
        return Promise.resolve({
          object: 'list',
          model: 'text-embedding-3-small',
          data: [{ object: 'embedding', index: 0, embedding: [0.5] }],
          usage: { prompt_tokens: 1, total_tokens: 1 },
        } satisfies EmbeddingResponse)
      },
    })

    const result = await handleEmbeddingsCore(
      { model: 'text-embedding-3-small', input: 'hello' },
      new Headers({ 'content-type': 'application/json' }),
      target,
    )

    expect(calls).toHaveLength(1)
    // Normalization still applies on the injected path.
    expect(calls[0]?.payload.input).toEqual(['hello'])
    expect(result).toMatchObject({ object: 'list' })
  })

  // Regression: createEmbeddings had no signal parameter at all, and this
  // route does not go through runPipeline (where the upstream signal is
  // wired), so a client disconnect left the upstream request running and the
  // configured upstream timeout had nothing to act on.
  test('handleEmbeddingsCore forwards an abort signal to the target', async () => {
    const controller = new AbortController()
    let abortedDuringCall: boolean | undefined

    const target = createFakeRouteTarget({
      embeddings: async (_payload, options) => {
        const signal = options?.signal
        if (!signal) {
          throw new Error('no signal reached the target')
        }
        // Abort while the upstream call is still in flight — that is the
        // window a client disconnect actually falls in.
        expect(signal.aborted).toBe(false)
        controller.abort()
        abortedDuringCall = signal.aborted

        return {
          object: 'list',
          model: 'text-embedding-3-small',
          data: [],
          usage: { prompt_tokens: 0, total_tokens: 0 },
        } satisfies EmbeddingResponse
      },
    })

    await handleEmbeddingsCore(
      { model: 'text-embedding-3-small', input: 'hello' },
      new Headers({ 'content-type': 'application/json' }),
      target,
      controller.signal,
    )

    expect(abortedDuringCall).toBe(true)
  })

  test('handleModelsCore uses an injected target on a cache miss', async () => {
    modelCache.clearModels()
    let getModelsCalls = 0
    const target = createFakeRouteTarget({
      getModels: () => {
        getModelsCalls++
        return Promise.resolve(buildModelsResponse(buildModel('claude-opus-4.6')))
      },
    })

    const result = await handleModelsCore(target) as { data: Array<{ id: string }> }

    expect(getModelsCalls).toBe(1)
    expect(result.data.map(model => model.id)).toEqual(['claude-opus-4.6'])
  })

  test('handleRetrieveResponseCore uses an injected target', async () => {
    const calls: Array<string> = []
    const target = createFakeRouteTarget({
      responseResources: {
        retrieve: (responseId) => {
          calls.push(responseId)
          return Promise.resolve({ id: responseId, object: 'response' })
        },
      },
    })

    const result = await handleRetrieveResponseCore({
      params: { responseId: 'resp_injected' },
      url: 'http://localhost/v1/responses/resp_injected',
      headers: new Headers(),
      signal: new AbortController().signal,
      target,
    })

    expect(calls).toEqual(['resp_injected'])
    expect(result).toMatchObject({ id: 'resp_injected' })
  })
})

// `createUpstreamSignal` deliberately ignores a client signal that is already
// aborted when it is created, so a route that bypasses runPipeline must refuse
// dispatch itself. Embeddings, the `/responses/{id}` resource handlers and the
// models cache miss used to skip that check and spend an upstream call on a
// caller that was already gone.

describe('direct routes refuse a caller that already aborted', () => {
  interface DirectRouteCase {
    name: string
    run: (target: RouteTarget, signal: AbortSignal, onClientAbort: () => void) => Promise<unknown>
  }

  const headers = () => new Headers({ 'content-type': 'application/json' })
  const cases: Array<DirectRouteCase> = [
    {
      name: 'embeddings',
      run: (target, signal, onClientAbort) => handleEmbeddingsCore(
        { model: 'text-embedding-3-small', input: 'hello' },
        headers(),
        target,
        signal,
        undefined,
        onClientAbort,
      ),
    },
    {
      name: 'retrieve response',
      run: (target, signal, onClientAbort) => handleRetrieveResponseCore({
        params: { responseId: 'resp_1' },
        url: 'http://localhost/v1/responses/resp_1',
        headers: headers(),
        signal,
        target,
        onClientAbort,
      }),
    },
    {
      name: 'list response input items',
      run: (target, signal, onClientAbort) => handleListResponseInputItemsCore({
        params: { responseId: 'resp_1' },
        url: 'http://localhost/v1/responses/resp_1/input_items',
        headers: headers(),
        signal,
        target,
        onClientAbort,
      }),
    },
    {
      name: 'response input tokens',
      run: (target, signal, onClientAbort) => handleCreateResponseInputTokensCore({
        body: { model: 'gpt-5', input: 'hello' },
        headers: headers(),
        signal,
        target,
        onClientAbort,
      }),
    },
    {
      name: 'delete response',
      run: (target, signal, onClientAbort) => handleDeleteResponseCore({
        params: { responseId: 'resp_1' },
        headers: headers(),
        signal,
        target,
        onClientAbort,
      }),
    },
    {
      name: 'models cache miss',
      run: (target, signal, onClientAbort) => {
        modelCache.clearModels()
        return handleModelsCore(target, undefined, signal, onClientAbort)
      },
    },
  ]

  for (const { name, run } of cases) {
    test(`${name} does not call upstream`, async () => {
      const upstreamCalls: Array<string> = []
      const called = (op: string) => () => {
        upstreamCalls.push(op)
        throw new Error(`Aborted request reached ${op}`)
      }
      const target = createFakeRouteTarget({
        embeddings: called('embeddings'),
        getModels: called('getModels'),
        responseResources: {
          retrieve: called('retrieve'),
          listInputItems: called('listInputItems'),
          createInputTokens: called('createInputTokens'),
          delete: called('delete'),
        },
      })
      const controller = new AbortController()
      controller.abort()
      let clientAborts = 0

      let error: unknown
      try {
        await run(target, controller.signal, () => clientAborts++)
      }
      catch (caught) {
        error = caught
      }

      expect(isClientAbortError(error)).toBe(true)
      expect(upstreamCalls).toEqual([])
      expect(clientAborts).toBe(1)
    })
  }
})
