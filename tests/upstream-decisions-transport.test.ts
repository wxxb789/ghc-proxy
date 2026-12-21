import type { DecisionsQuestionMapping } from '~/slices/decisions/translators/mapping'

import { afterEach, describe, expect, test } from 'bun:test'
import consola from 'consola'

import { HTTPError } from '~/lib/error'
import { isTimeoutLikeError } from '~/lib/timeout-error'
import { ClientAbortError, isClientAbortError } from '~/lib/upstream-signal'
import { normalizeDecisionsUpstreamError } from '~/slices/decisions/translators/errors'
import { requireOp } from '~/targets'
import { UpstreamRequestQueue } from '~/targets/upstream-queue'
import { createAbortableErrorStream, createDeterministicQueue, createTestGitHubTarget } from './helpers/upstream-transport'

const choiceQuestions: Array<DecisionsQuestionMapping> = [{
  key: 'q0',
  name: null,
  kind: 'choice',
  choiceValues: [
    { key: 'c0', value: true },
    { key: 'c1', value: false },
  ],
}]

const emptySystemOnePayload = { model: 'microsoft-decision-1', state: 'evidence', questions: {} }

describe('systemone transport', () => {
  const originalConsolaError = consola.error
  afterEach(() => {
    consola.error = originalConsolaError
  })

  test('normalizes validation evidence before the shared upstream logger sees it', async () => {
    let logged = 0
    consola.error = ((..._args: unknown[]) => {
      logged++
    }) as typeof consola.error
    const { target } = createTestGitHubTarget(async () => Response.json({
      detail: [{ loc: ['body', 'questions', 'q0', 'criteria', 'c1'], msg: 'bad choice evidence', type: 'value_error', input: 'SENSITIVE EVIDENCE' }],
    }, { status: 422 }))

    let error: unknown
    try {
      await requireOp(target, 'systemOne')(emptySystemOnePayload, {
        errorMapper: (message, response) => normalizeDecisionsUpstreamError(message, response, choiceQuestions),
      })
    }
    catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(HTTPError)
    const httpError = error as HTTPError
    expect(httpError.status).toBe(422)
    expect(httpError.body.error).toMatchObject({
      type: 'invalid_request_error',
      param: 'questions[0].choices[1]',
      code: 'upstream_validation_error',
      details: [{ path: 'questions[0].choices[1]', message: 'bad choice evidence', code: 'value_error' }],
    })
    expect(JSON.stringify(httpError.body)).not.toContain('SENSITIVE EVIDENCE')
    expect(logged).toBe(0)
  })

  test('posts the translated payload to /v1/systemone with the caller signal', async () => {
    let capturedUrl = ''
    let capturedInit: RequestInit | undefined
    const { target } = createTestGitHubTarget(async (input, init) => {
      capturedUrl = String(input)
      capturedInit = init
      return Response.json({ model: 'microsoft-decision-1', answers: {}, usage: { input_tokens: 1, output_tokens: 1 } })
    })
    const controller = new AbortController()
    const payload = { model: 'microsoft-decision-1', state: 'evidence', questions: { q0: { type: 'noul' as const, instructions: 'Is it?' } } }

    await requireOp(target, 'systemOne')(payload, { signal: controller.signal })

    expect(capturedUrl.endsWith('/v1/systemone')).toBe(true)
    expect(capturedInit?.method).toBe('POST')
    expect(capturedInit?.signal).toBe(controller.signal)
    expect(JSON.parse(String(capturedInit?.body))).toEqual(payload)
    const headers = new Headers(capturedInit?.headers)
    expect(headers.get('authorization')).toBe('Bearer test-token')
    expect(headers.get('copilot-integration-id')).toBe('vscode-chat')
  })

  test('replays capacity failures but not ambiguous 5xx responses', async () => {
    consola.error = ((..._args: unknown[]) => {}) as typeof consola.error
    const valid = {
      model: 'microsoft-decision-1',
      answers: { q0: { type: 'choice', choice: 'c0', confidence: 0.9, probabilities: { c0: 0.9, c1: 0.1 } } },
      usage: { input_tokens: 1, output_tokens: 1 },
    }
    const buildClient = (status: number, calls: { n: number }) => {
      const { queue: requestQueue } = createDeterministicQueue()
      return createTestGitHubTarget(async () => {
        calls.n++
        return calls.n === 1 ? new Response('busy', { status }) : Response.json(valid)
      }, { queue: requestQueue }).target
    }

    for (const status of [429, 529]) {
      const calls = { n: 0 }
      await requireOp(buildClient(status, calls), 'systemOne')(emptySystemOnePayload)
      expect(calls.n).toBe(2)
    }
    const calls = { n: 0 }
    await expect(requireOp(buildClient(500, calls), 'systemOne')(emptySystemOnePayload)).rejects.toMatchObject({ status: 500 })
    expect(calls.n).toBe(1)
  })

  test('prevents dispatch when the caller aborts during queue wait', async () => {
    const requestQueue = new UpstreamRequestQueue({ concurrency: 1 }, { logger: { warn: () => {} } })
    const firstStarted = Promise.withResolvers<void>()
    const heldResponse = Promise.withResolvers<Response>()
    const firstPromise = requestQueue.dispatch(() => {
      firstStarted.resolve()
      return heldResponse.promise
    }, { url: 'https://api.githubcopilot.com/held' })
    await firstStarted.promise

    let fetchCalls = 0
    const { target } = createTestGitHubTarget(async () => {
      fetchCalls++
      return Response.json({})
    }, { queue: requestQueue })
    const controller = new AbortController()
    const pending = requireOp(target, 'systemOne')(emptySystemOnePayload, { signal: controller.signal })

    for (let i = 0; i < 20 && requestQueue.snapshot().pending === 0; i++)
      await Promise.resolve()
    expect(requestQueue.snapshot().pending).toBe(1)
    controller.abort('cancelled')

    await expect(pending).rejects.toBe('cancelled')
    expect(fetchCalls).toBe(0)
    heldResponse.resolve(new Response('ok'))
    ;(await firstPromise).release()
  })

  test('releases the lease when the caller aborts during the body read', async () => {
    const requestQueue = new UpstreamRequestQueue({ concurrency: 1 }, { logger: { warn: () => {} } })
    const fetchStarted = Promise.withResolvers<void>()
    const { target } = createTestGitHubTarget(
      async (_input, init) => new Response(createAbortableErrorStream(init?.signal, () => fetchStarted.resolve()), { status: 200 }),
      { queue: requestQueue },
    )
    const controller = new AbortController()
    const pending = requireOp(target, 'systemOne')(emptySystemOnePayload, { signal: controller.signal })

    await fetchStarted.promise
    controller.abort()
    await expect(pending).rejects.toBeDefined()
    expect(requestQueue.snapshot().active).toBe(0)
  })
})

describe('decisions error-body transport', () => {
  const originalConsolaError = consola.error
  afterEach(() => {
    consola.error = originalConsolaError
  })

  test.each([
    { name: 'preserves a client abort while the error body is read', makeReason: () => new ClientAbortError(), verify: isClientAbortError },
    { name: 'preserves a deadline miss while the error body is read', makeReason: () => new DOMException('The operation was aborted.', 'AbortError'), verify: isTimeoutLikeError },
  ])('$name', async ({ makeReason, verify }) => {
    consola.error = ((..._args: unknown[]) => {}) as typeof consola.error
    const requestQueue = new UpstreamRequestQueue({ concurrency: 1 }, { logger: { warn: () => {} } })
    const bodyStarted = Promise.withResolvers<void>()
    const { target } = createTestGitHubTarget(
      async (_input, init) => new Response(createAbortableErrorStream(init?.signal, () => bodyStarted.resolve()), { status: 422 }),
      { queue: requestQueue },
    )
    const controller = new AbortController()
    const pending = requireOp(target, 'systemOne')(emptySystemOnePayload, {
      signal: controller.signal,
      errorMapper: (message, response) => normalizeDecisionsUpstreamError(message, response, choiceQuestions),
    })

    await bodyStarted.promise
    controller.abort(makeReason())

    let error: unknown
    try {
      await pending
    }
    catch (caught) {
      error = caught
    }
    expect(verify(error)).toBe(true)
    expect(requestQueue.snapshot().active).toBe(0)
  })

  test('preserves the status and Retry-After when the error body stream fails', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"detail":"partial'))
      },
      pull(controller) {
        controller.error(new Error('socket reset mid-body'))
      },
    })
    const error = await normalizeDecisionsUpstreamError('Upstream error', new Response(stream, { status: 429, headers: { 'Retry-After': '7' } }))
    const response = error.toResponse()

    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('7')
    expect(await response.json()).toEqual({ error: { message: 'Upstream error', type: 'rate_limit_error' } })
  })
})

describe('native decisions transport', () => {
  const originalConsolaError = consola.error
  afterEach(() => {
    consola.error = originalConsolaError
  })

  const payload = {
    model: 'gpt-6-luna-decisions',
    input: 'evidence',
    questions: [{ type: 'predicate' as const, name: 'q', instructions: 'Is it?' }],
  }

  function buildClient(responses: Array<() => Response>, captured: Array<{ url: string, init?: RequestInit }>) {
    const { queue: requestQueue } = createDeterministicQueue()
    return createTestGitHubTarget(async (input, init) => {
      captured.push({ url: String(input), init })
      return responses[captured.length - 1]!()
    }, { queue: requestQueue }).target
  }

  test('posts the public payload to /v1/decisions and replays capacity failures', async () => {
    const captured: Array<{ url: string, init?: RequestInit }> = []
    const result = { model: 'gpt-6-luna', answers: [], usage: {} }
    const target = buildClient([() => new Response('busy', { status: 429 }), () => Response.json(result)], captured)

    expect(await requireOp(target, 'decisions')(payload)).toEqual(result)
    expect(captured).toHaveLength(2)
    expect(captured[1]?.url.endsWith('/v1/decisions')).toBe(true)
    expect(JSON.parse(String(captured[1]?.init?.body))).toEqual(payload)
  })

  test('passes public error envelopes through and wraps plain-text gateway errors', async () => {
    consola.error = ((..._args: unknown[]) => {}) as typeof consola.error
    const envelope = {
      error: { message: 'Choice values must be unique within the question.', type: 'invalid_request_error', param: 'questions[0].choices[1].value', code: null },
    }
    const captured: Array<{ url: string, init?: RequestInit }> = []
    const target = buildClient([
      () => Response.json(envelope, { status: 400 }),
      () => new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain' } }),
    ], captured)

    await expect(requireOp(target, 'decisions')(payload)).rejects.toMatchObject({ status: 400, body: envelope })
    await expect(requireOp(target, 'decisions')(payload)).rejects.toMatchObject({ status: 400, body: { error: { message: 'Bad Request' } } })
    expect(captured).toHaveLength(2)
  })
})
