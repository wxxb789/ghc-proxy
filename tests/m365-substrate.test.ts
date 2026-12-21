import { afterEach, expect, mock, test } from 'bun:test'

import { createTargetRuntime, initializeM365Target } from '~/accounts/target-runtime'
import { CopilotClient } from '~/clients'
import { prepareSubstrateMessages } from '~/clients/m365-substrate'
import { fetchM365Models } from '~/clients/m365-upstream'
import { setMsalBrokerLoader } from '~/clients/msc-auth'
import { setProviderConfigForTests } from '~/lib/provider-config'
import { checkMessagesFallbackTarget } from '~/routes/messages/fallback-eligibility'
import { handleMessagesCore } from '~/routes/messages/handler'
import { getTargetAvailability, runWithAccountRuntime } from '~/state/account-runtime'
import { BROKER_ACCOUNT, brokerResult, createTestBroker, SUBSTRATE } from './helpers/m365'

afterEach(() => {
  setProviderConfigForTests()
  setMsalBrokerLoader()
})

test('uses a static Messages-only catalog and honors configured catalog replacement', async () => {
  const noFetch = mock(() => Promise.reject(new Error('Substrate does not expose /models')))
  const defaults = await fetchM365Models('test-token', SUBSTRATE, noFetch)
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
  expect(defaults.data[0]).toMatchObject({ supported_endpoints: ['/v1/messages'], capabilities: { limits: { max_context_window_tokens: 800_000, max_output_tokens: 16_384 }, supports: { reasoning_effort: ['low', 'medium', 'high', 'max'] } } })
  const endpoint = { ...SUBSTRATE, models: [{ id: 'custom-model', upstreamModel: 'upstream-custom', displayName: 'Custom model', maxOutputTokens: 100, contextWindow: 1000 }] }
  setProviderConfigForTests({ m365: { endpoints: [endpoint] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)
  expect(getTargetAvailability(runtime)).toMatchObject({ status: 'ready' })
  const client = new CopilotClient(runtime.auth, { accountType: 'individual', upstream: 'm365' }, { runtime, fetch: Object.assign(noFetch, { preconnect: fetch.preconnect }) })
  const custom = await client.getModels()
  expect(custom.data.map(model => model.id)).toEqual(['custom-model'])
  expect(custom.data[0]).toMatchObject({ name: 'Custom model', capabilities: { limits: { max_output_tokens: 100, max_context_window_tokens: 1000 } } })
  expect(runtime.models.getModelIds()).toEqual(['custom-model'])
  expect(noFetch).not.toHaveBeenCalled()
})

test.each([200, 401])('dispatches /messages and retries exactly once with a new token (retry status %s)', async (status) => {
  setProviderConfigForTests({ m365: { endpoints: [{ ...SUBSTRATE, serviceTier: 'example-tier', taxonomy: { agent: 'example-agent' } }] } })
  const silent = mock(async ({ forceRefresh }: { forceRefresh?: boolean }) => brokerResult(BROKER_ACCOUNT, forceRefresh ? 'fresh' : 'stale'))
  setMsalBrokerLoader(async () => createTestBroker({ acquireTokenSilent: silent }))
  const request = mock(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(
    { id: 'message' },
    { status: request.mock.calls.length === 1 ? 401 : status },
  ))
  const runtime = createTargetRuntime('m365', 'm365')
  const client = new CopilotClient(runtime.auth, { accountType: 'individual', upstream: 'm365' }, { runtime, fetch: Object.assign(request, { preconnect: fetch.preconnect }) })
  const result = client.createMessages({ model: 'claude-opus-5.5', messages: [{ role: 'user', content: 'hello' }], max_tokens: 8192, thinking: { type: 'enabled', budget_tokens: 4096 } }, 'beta-example', { sessionSeed: 'conversation-seed', anthropicVersion: '2023-06-01' })
  if (status === 200)
    expect(await result).toEqual({ id: 'message' })
  else
    await expect(result).rejects.toMatchObject({ status: 401 })
  expect(silent).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledTimes(2)
  const [[url, first], [, second]] = request.mock.calls
  expect(url).toBe(`${SUBSTRATE.endpoint}/messages`)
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
  expect(headers.get('x-metadata-tenant-id')).toBe(SUBSTRATE.tenantId)
  expect(headers.get('x-llm-service-tier')).toBe('example-tier')
  expect(headers.get('X-Taxonomy-Experience')).toBe('AppCopilots')
  expect(headers.get('X-Taxonomy-Agent')).toBe('example-agent')
  expect(headers.get('X-Taxonomy-InferenceStep')).toBe('InferenceTest')
  expect(headers.get('X-Taxonomy-TrafficType')).toBe('Test')
  expect(headers.get('anthropic-beta')).toBe('beta-example')
  expect(headers.get('anthropic-version')).toBe('2023-06-01')
  expect(headers.has('X-ClientType')).toBe(false)
})

test('converts adaptive effort for budget models without discarding output format or raising max_tokens', () => {
  const format = { type: 'json_schema' as const, schema: { type: 'object' } }
  const { body, upstreamModel } = prepareSubstrateMessages(SUBSTRATE, {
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

test('preserves the requested reasoning effort through the native Messages route for a Substrate budget model', async () => {
  setProviderConfigForTests({ m365: { endpoints: [SUBSTRATE] } })
  setMsalBrokerLoader(async () => createTestBroker())
  const runtime = createTargetRuntime('m365', 'm365')
  await initializeM365Target(runtime)
  const previousFetch = globalThis.fetch
  const dispatch = mock(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({
    id: 'message',
    type: 'message',
    model: 'claude-haiku-4.5',
    role: 'assistant',
    content: [{ type: 'text', text: 'hello' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }))
  globalThis.fetch = Object.assign(dispatch, { preconnect: previousFetch.preconnect })
  try {
    await runWithAccountRuntime(runtime, () => handleMessagesCore({
      requestId: 'substrate-thinking-test',
      signal: new AbortController().signal,
      headers: new Headers({ 'anthropic-version': '2025-01-01', 'x-conversation-id': 'route-seed' }),
      body: { model: 'claude-haiku-4.5', max_tokens: 8192, thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, messages: [{ role: 'user', content: 'hello' }] },
    }))
    expect(dispatch).toHaveBeenCalledTimes(1)
    const [url, init] = dispatch.mock.calls[0]!
    expect(url).toBe(`${SUBSTRATE.endpoint}/messages`)
    expect(JSON.parse(String(init?.body))).toMatchObject({ thinking: { type: 'enabled', budget_tokens: 1024 } })
    expect(new Headers(init?.headers).get('anthropic-version')).toBe('2025-01-01')
  }
  finally {
    globalThis.fetch = previousFetch
  }
})

test('allows overload fallback for Substrate structured-output requests', async () => {
  setProviderConfigForTests({ m365: { endpoints: [SUBSTRATE] } })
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
