import { afterEach, expect, mock, test } from 'bun:test'

import { createTargetRuntime, initializeM365Target } from '~/accounts/target-runtime'
import { setMsalBrokerLoader } from '~/clients/msc-auth'
import { setProviderConfigForTests } from '~/lib/provider-config'
import { rewriteModel } from '~/pipeline/model-rewrite'
import { checkMessagesFallbackTarget } from '~/slices/messages/fallback-eligibility'
import { handleMessagesCore } from '~/slices/messages/handler'
import { getTargetAvailability, rebindAccountTarget, runWithAccountRuntime } from '~/state/account-runtime'
import { createM365LokiTarget, createM365SbtTarget, requireOp } from '~/targets'
import { fetchM365Models } from '~/targets/m365-catalog'
import { prepareSbtMessages } from '~/targets/m365-sbt-protocol'
import { UpstreamRequestQueue } from '~/targets/upstream-queue'
import { BROKER_ACCOUNT, brokerResult, createTestBroker, LOKI, SBT } from './helpers/m365'

afterEach(() => {
  setProviderConfigForTests()
  setMsalBrokerLoader()
})

test('uses a static Messages-only catalog and honors configured catalog replacement', async () => {
  const noFetch = mock(() => Promise.reject(new Error('SBT does not expose /models')))
  const defaults = await fetchM365Models('test-token', SBT, noFetch)
  expect(defaults.data.map(model => model.id)).toEqual([
    'claude-opus-5.5',
    'claude-sonnet-5.5',
    'claude-haiku-5.5',
    'claude-fable-5',
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-opus-4.8',
    'claude-opus-4.7',
    'claude-opus-4.6',
    'claude-sonnet-4.6',
    'claude-sonnet-4.5',
    'claude-haiku-4.5',
  ])
  expect(defaults.data[0]).toMatchObject({ supported_endpoints: ['/v1/messages'], capabilities: { limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 128_000 }, supports: { reasoning_effort: ['low', 'medium', 'high', 'max'] } } })
  const endpoint = { ...SBT, models: [{ id: 'custom-model', upstreamModel: 'upstream-custom', displayName: 'Custom model', maxOutputTokens: 100, contextWindow: 1000 }] }
  setProviderConfigForTests({ m365: { endpoints: [endpoint] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)
  expect(getTargetAvailability(runtime)).toMatchObject({ status: 'ready' })
  const target = createM365SbtTarget(runtime, { fetch: Object.assign(noFetch, { preconnect: fetch.preconnect }) })
  const custom = await target.getModels()
  expect(custom.data.map(model => model.id)).toEqual(['custom-model'])
  expect(custom.data[0]).toMatchObject({ name: 'Custom model', capabilities: { limits: { max_output_tokens: 100, max_context_window_tokens: 1000 } } })
  expect(runtime.models.getModelIds()).toEqual(['custom-model'])
  expect(noFetch).not.toHaveBeenCalled()
})

test.each([200, 401])('dispatches /messages and retries exactly once with a new token (retry status %s)', async (status) => {
  setProviderConfigForTests({ m365: { endpoints: [{ ...SBT, serviceTier: 'example-tier', taxonomy: { agent: 'example-agent' } }] } })
  const silent = mock(async ({ forceRefresh }: { forceRefresh?: boolean }) => brokerResult(BROKER_ACCOUNT, forceRefresh ? 'fresh' : 'stale'))
  setMsalBrokerLoader(async () => createTestBroker({ acquireTokenSilent: silent }))
  const request = mock(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(
    { id: 'message' },
    { status: request.mock.calls.length === 1 ? 401 : status },
  ))
  const runtime = createTargetRuntime('m365', 'm365')
  const target = createM365SbtTarget(runtime, { fetch: Object.assign(request, { preconnect: fetch.preconnect }) })
  const result = requireOp(target, 'messages')({ model: 'claude-opus-5.5', messages: [{ role: 'user', content: 'hello' }], max_tokens: 8192, thinking: { type: 'enabled', budget_tokens: 4096 } }, { anthropicBetaHeader: 'beta-example', sessionSeed: 'conversation-seed', anthropicVersion: '2023-06-01' })
  if (status === 200)
    expect(await result).toEqual({ id: 'message' })
  else
    await expect(result).rejects.toMatchObject({ status: 401 })
  expect(silent).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledTimes(2)
  const [[url, first], [, second]] = request.mock.calls
  expect(url).toBe(`${SBT.endpoint}/messages`)
  expect(first?.redirect).toBe('error')
  expect(first?.body).toEqual(second?.body)
  const body = JSON.parse(String(first?.body))
  expect(body).not.toHaveProperty('model')
  expect(body).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } })
  const headers = new Headers(first?.headers)
  const retry = new Headers(second?.headers)
  const sessionId = headers.get('X-SessionId')
  expect(sessionId).toMatch(/^[\da-f-]{36}$/)
  expect(headers.get('x-sticky-route-session-ticket')).toBe(sessionId)
  expect(retry.get('X-SessionId')).toBe(sessionId)
  expect(retry.get('X-InteractionId')).not.toBe(headers.get('X-InteractionId'))
  expect(headers.get('Authorization')).toBe('Bearer stale')
  expect(retry.get('Authorization')).toBe('Bearer fresh')
  expect(headers.get('X-ModelType')).toBe('prod-anthropic-claude-opus-5-5')
  expect(headers.get('x-llm-models')).toBe(headers.get('X-ModelType'))
  expect(headers.get('x-metadata-tenant-id')).toBe(SBT.tenantId)
  expect(headers.get('x-llm-service-tier')).toBe('example-tier')
  expect(headers.get('X-Taxonomy-Experience')).toBe('AppCopilots')
  expect(headers.get('X-Taxonomy-Agent')).toBe('example-agent')
  expect(headers.get('X-Taxonomy-InferenceStep')).toBe('InferenceTest')
  expect(headers.get('X-Taxonomy-TrafficType')).toBe('Test')
  expect(headers.get('X-CV')).toMatch(/^[\da-f-]{36}$/)
  expect(headers.has('X-ScenarioGUID')).toBe(false)
  expect(headers.get('anthropic-beta')).toBe('beta-example')
  expect(headers.get('anthropic-version')).toBe('2023-06-01')
  expect(headers.has('X-ClientType')).toBe(false)
})

test('forwards scenarioGuid, opt-out sticky route, body model, and client attribution headers for SBT', async () => {
  const scenarioGuid = '00000000-0000-4000-8000-000000000099'
  const promptId = '11111111-2222-4333-8444-555555555555'
  const sessionId = '22222222-3333-4444-8555-666666666666'
  setProviderConfigForTests({
    m365: {
      endpoints: [{
        ...SBT,
        scenarioGuid,
        stickyRoute: 'opt-out',
        sendModelInBody: true,
      }],
    },
  })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)
  const dispatch = mock(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({
    id: 'message',
    type: 'message',
    model: 'claude-opus-5.5',
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }))
  rebindAccountTarget(runtime, { fetch: Object.assign(dispatch, { preconnect: fetch.preconnect }) })
  await runWithAccountRuntime(runtime, () => handleMessagesCore({
    requestId: 'sbt-attribution-test',
    signal: new AbortController().signal,
    headers: new Headers({
      'x-claude-code-prompt-id': promptId,
      'x-claude-code-session-id': sessionId,
      'x-cv': 'client-cv-1',
    }),
    body: { model: 'claude-opus-5.5', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }] },
  }))
  expect(dispatch).toHaveBeenCalledTimes(1)
  const [, init] = dispatch.mock.calls[0]!
  const headers = new Headers(init?.headers)
  expect(headers.get('X-ScenarioGUID')).toBe(scenarioGuid)
  expect(headers.get('x-sticky-route-session-ticket')).toBe('opt-out')
  expect(headers.get('X-InteractionId')).toBe(promptId)
  expect(headers.get('X-SessionId')).toBe(sessionId)
  expect(headers.get('X-CV')).toBe('client-cv-1')
  expect(JSON.parse(String(init?.body)).model).toBe('prod-anthropic-claude-opus-5-5')
})

test('converts adaptive effort for budget models without discarding output format or raising max_tokens', () => {
  const format = { type: 'json_schema' as const, schema: { type: 'object' } }
  const { body, upstreamModel } = prepareSbtMessages(SBT, {
    model: 'claude-opus-4.6',
    messages: [],
    max_tokens: 4096,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high', format },
  })
  expect(upstreamModel).toBe('dev-anthropic-claude-opus-4-6')
  expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 4095 })
  expect(body.output_config).toEqual({ format })
  expect(body.max_tokens).toBe(4096)
})

test('preserves the requested reasoning effort through the native Messages route for an SBT budget model', async () => {
  setProviderConfigForTests({ m365: { endpoints: [SBT] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)
  const dispatch = mock(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({
    id: 'message',
    type: 'message',
    model: 'claude-haiku-4.5',
    role: 'assistant',
    content: [{ type: 'text', text: 'hello' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }))
  rebindAccountTarget(runtime, { fetch: Object.assign(dispatch, { preconnect: fetch.preconnect }) })
  await runWithAccountRuntime(runtime, () => handleMessagesCore({
    requestId: 'sbt-thinking-test',
    signal: new AbortController().signal,
    headers: new Headers({ 'anthropic-version': '2025-01-01', 'x-conversation-id': 'route-seed' }),
    body: { model: 'claude-haiku-4.5', max_tokens: 8192, thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, messages: [{ role: 'user', content: 'hello' }] },
  }))
  expect(dispatch).toHaveBeenCalledTimes(1)
  const [url, init] = dispatch.mock.calls[0]!
  expect(url).toBe(`${SBT.endpoint}/messages`)
  expect(JSON.parse(String(init?.body))).toMatchObject({ thinking: { type: 'enabled', budget_tokens: 1024 } })
  expect(new Headers(init?.headers).get('anthropic-version')).toBe('2025-01-01')
})

test('allows overload fallback for SBT structured-output requests', async () => {
  setProviderConfigForTests({ m365: { endpoints: [SBT] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)
  const fallbackModel = runtime.models.findById('claude-sonnet-5.5')!

  const eligibility = runWithAccountRuntime(runtime, () => checkMessagesFallbackTarget({
    model: 'claude-opus-5.5',
    max_tokens: 4096,
    messages: [{ role: 'user', content: 'hello' }],
    output_config: { format: { type: 'json_schema', schema: { type: 'object' } } },
  }, fallbackModel))

  expect(eligibility).toEqual({ ok: true })
})

test('enforces >=300s Retry-After floor, Retry-After-Ms, account cooldown, and x-request-id alias on 429 user throttle', async () => {
  setProviderConfigForTests({ m365: { endpoints: [SBT] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)
  let now = 10_000
  const queue = new UpstreamRequestQueue({
    concurrency: 1,
    maxRetries: 2,
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    maxQueueDepth: 8,
    recoveryBudgetMs: 30_000,
  }, { now: () => now, wallNow: () => now })
  const upstream = mock(async () => new Response(JSON.stringify({ error: { message: 'User throttled' } }), {
    status: 429,
    headers: {
      'content-type': 'application/json',
      'retry-after': '1',
      'x-ms-throttle-scope': 'User',
      'request-id': 'sbt-req-429',
    },
  }))
  const target = createM365SbtTarget(runtime, {
    queue,
    fetch: Object.assign(upstream, { preconnect: fetch.preconnect }),
  })

  let caught: { status?: number, headers?: Headers } | undefined
  try {
    await requireOp(target, 'messages')({ model: 'claude-opus-5.5', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }] })
  }
  catch (error) {
    caught = error as { status?: number, headers?: Headers }
  }
  expect(upstream).toHaveBeenCalledTimes(1)
  expect(caught?.status).toBe(429)
  expect(caught?.headers?.get('retry-after')).toBe('300')
  expect(caught?.headers?.get('retry-after-ms')).toBe('300000')
  expect(caught?.headers?.get('x-request-id')).toBe('sbt-req-429')
  expect(queue.snapshot().accountCooldown).toBe(true)

  now += 400_000
  const largeUpstream = mock(async () => new Response(JSON.stringify({ error: { message: 'User throttled' } }), {
    status: 429,
    headers: {
      'content-type': 'application/json',
      'retry-after': '600',
      'x-ms-throttle-scope': 'user',
    },
  }))
  const largeRetryTarget = createM365SbtTarget(runtime, {
    queue,
    fetch: Object.assign(largeUpstream, { preconnect: fetch.preconnect }),
  })
  let largeCaught: { status?: number, headers?: Headers } | undefined
  try {
    await requireOp(largeRetryTarget, 'messages')({ model: 'claude-opus-5.5', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }] })
  }
  catch (error) {
    largeCaught = error as { status?: number, headers?: Headers }
  }
  expect(largeCaught?.status).toBe(429)
  expect(largeCaught?.headers?.get('retry-after')).toBe('600')
  expect(largeCaught?.headers?.get('retry-after-ms')).toBe('600000')
})

const unsupportedBeta = 'anthropic-beta feature is not supported'
const namedBetaError = `${unsupportedBeta}: unknown-beta-2026`
const combinedBetas = 'context-1m-2025-08-07,unknown-beta-2026'

test.each([
  { name: 'retries with the other beta intact when the rejected beta is named', firstError: namedBetaError, retryError: undefined, expectedBetas: [combinedBetas, 'context-1m-2025-08-07'] },
  { name: 'returns the second beta error even when the retry still sends a beta', firstError: namedBetaError, retryError: `${unsupportedBeta}: context-1m-2025-08-07`, expectedBetas: [combinedBetas, 'context-1m-2025-08-07'] },
  { name: 'strips the entire header when the error does not name a beta', firstError: unsupportedBeta, retryError: unsupportedBeta, expectedBetas: [combinedBetas, null] },
  { name: 'returns an unrelated 400 without retrying', firstError: 'Invalid message content', retryError: undefined, expectedBetas: [combinedBetas] },
])('$name', async ({ firstError, retryError, expectedBetas }) => {
  setProviderConfigForTests({ m365: { endpoints: [LOKI] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  const seenBetas: Array<string | null> = []
  const upstream = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    seenBetas.push(new Headers(init?.headers).get('anthropic-beta'))
    const message = seenBetas.length === 1 ? firstError : retryError
    if (message) {
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message } },
        { status: 400 },
      )
    }
    return Response.json({ id: 'msg_ok' })
  })
  const target = createM365LokiTarget(runtime, { fetch: Object.assign(upstream, { preconnect: fetch.preconnect }) })

  const result = requireOp(target, 'messages')(
    { model: 'claude-opus-5.5', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }] },
    { anthropicBetaHeader: combinedBetas },
  )
  const expectedError = expectedBetas.length === 1 ? firstError : retryError
  if (expectedError) {
    await expect(result).rejects.toMatchObject({
      status: 400,
      body: { error: { type: 'invalid_request_error', message: expectedError } },
    })
  }
  else {
    expect(await result).toEqual({ id: 'msg_ok' })
  }
  expect<readonly (string | null)[]>(seenBetas).toEqual(expectedBetas)
})

test('auto-corrects dashed/dotted SBT model names and falls back within custom SBT catalog', async () => {
  const dashedCatalogEndpoint = {
    ...SBT,
    models: [
      { id: 'claude-opus-5-5', upstreamModel: 'dev-anthropic-claude-opus-5-5', thinkingMode: 'adaptive' as const },
      { id: 'claude-sonnet-5-5', upstreamModel: 'dev-anthropic-claude-sonnet-5-5', thinkingMode: 'adaptive' as const },
    ],
  }
  setProviderConfigForTests({ m365: { endpoints: [dashedCatalogEndpoint] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)

  runWithAccountRuntime(runtime, () => {
    expect(rewriteModel('claude-opus-5.5')).toEqual({
      originalModel: 'claude-opus-5.5',
      model: 'claude-opus-5-5',
      reason: 'AUTO_CORRECT',
    })
    expect(rewriteModel('claude-opus-4-6')).toEqual({
      originalModel: 'claude-opus-4-6',
      model: 'claude-opus-5-5',
      reason: 'AUTO_CORRECT',
    })
    expect(rewriteModel('claude-haiku-4.5')).toEqual({
      originalModel: 'claude-haiku-4.5',
      model: 'claude-haiku-4.5',
    })
  })

  expect(prepareSbtMessages(SBT, { model: 'claude-opus-5-5', max_tokens: 1024, messages: [] }).upstreamModel)
    .toBe('prod-anthropic-claude-opus-5-5')
  expect(prepareSbtMessages(dashedCatalogEndpoint, { model: 'claude-opus-5.5', max_tokens: 1024, messages: [] }).upstreamModel)
    .toBe('dev-anthropic-claude-opus-5-5')
})

test('dispatches OpenAI-protocol SBT models to /responses and /chat/completions and keeps protocols apart', async () => {
  const endpoint = {
    ...SBT,
    sendModelInBody: true,
    models: [
      { id: 'claude-sonnet-5.6', upstreamModel: 'dev-anthropic-claude-sonnet-5-6', thinkingMode: 'adaptive' as const },
      { id: 'gpt-6.3-astra', upstreamModel: 'dev-gpt-6.3-astra', api: 'openai' as const, maxOutputTokens: 128_000 },
    ],
  }
  setProviderConfigForTests({ m365: { endpoints: [endpoint] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)
  const request = mock(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ id: 'ok' }))
  const target = createM365SbtTarget(runtime, { fetch: Object.assign(request, { preconnect: fetch.preconnect }) })

  const catalog = await target.getModels()
  expect(catalog.data.map(model => [model.id, model.vendor, model.supported_endpoints])).toEqual([
    ['claude-sonnet-5.6', 'anthropic', ['/v1/messages']],
    ['gpt-6.3-astra', 'openai', ['/responses', '/chat/completions']],
  ])
  expect(catalog.data[1]?.capabilities.supports.reasoning_effort).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

  await requireOp(target, 'responses')({ model: 'gpt-6-3-astra', input: 'hi' })
  await requireOp(target, 'chatCompletions')({ model: 'gpt-6.3-astra', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
  const [[responsesUrl, responsesInit], [chatUrl, chatInit]] = request.mock.calls
  expect(responsesUrl).toBe(`${SBT.endpoint}/responses`)
  expect(chatUrl).toBe(`${SBT.endpoint}/chat/completions`)
  expect(new Headers(responsesInit?.headers).get('X-ModelType')).toBe('dev-gpt-6.3-astra')
  expect(new Headers(chatInit?.headers).get('x-llm-models')).toBe('dev-gpt-6.3-astra')
  expect(new Headers(chatInit?.headers).has('anthropic-version')).toBe(true)
  expect(JSON.parse(String(responsesInit?.body))).toEqual({ model: 'dev-gpt-6.3-astra', input: 'hi' })
  expect(JSON.parse(String(chatInit?.body))).toEqual({
    model: 'dev-gpt-6.3-astra',
    max_completion_tokens: 64,
    messages: [{ role: 'user', content: 'hi' }],
  })

  expect(() => requireOp(target, 'responses')({ model: 'claude-sonnet-5.6', input: 'hi' }))
    .toThrow(expect.objectContaining({ status: 400 }))
  expect(() => requireOp(target, 'messages')({ model: 'gpt-6.3-astra', max_tokens: 16, messages: [] }))
    .toThrow(expect.objectContaining({ status: 400 }))
  expect(request).toHaveBeenCalledTimes(2)
})
