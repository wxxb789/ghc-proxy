import type { RecoveryEvent } from '~/lib/request-logger'
import type { AccountRuntime } from '~/state'
import type { CopilotUsageResponse, Model } from '~/types'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { M365_MODELS } from '~/clients/m365-upstream'
import { UpstreamRequestQueue } from '~/clients/upstream-queue'
import { getCachedConfig } from '~/lib/config'
import {
  DashboardQuotaCache,
  getDashboardAccount,
  getDashboardBehavior,
  getDashboardModels,
} from '~/routes/dashboard/handler'
import { resolveMessagesStrategyName } from '~/routes/messages/strategy-registry'
import {
  authStore,
  createAccountRuntime,
  modelCache,
  runtimeStore,
  runWithAccountRuntime,
} from '~/state'
import { rewriteModel } from '~/transform/model-rewrite'

import {
  buildGptModel,
  buildModel,
  buildModelsResponse,
  clearConfig,
  restoreStateSnapshot,
  saveStateSnapshot,
} from './helpers'

let snapshot: ReturnType<typeof saveStateSnapshot>

beforeEach(() => {
  snapshot = saveStateSnapshot()
  clearConfig()
  runtimeStore.requests.reset()
})

afterEach(() => {
  runtimeStore.requests.reset()
  clearConfig()
  restoreStateSnapshot(snapshot)
})

describe('dashboard model introspection', () => {
  test('normalizes billing rates and only retains a differently priced long-context tier', () => {
    const standard = { input_price: 100, cache_read_price: 8.75, cache_write_price: 125, output_price: 500, max_prompt_tokens: 272_000 }
    const tokenPrices = { batch_size: 500_000, default: standard }
    modelCache.cacheModels(buildModelsResponse(
      buildModel('tiered', { billing: { token_prices: { ...tokenPrices, long_context: { ...standard, output_price: 750 } } } }),
      buildModel('flat', { billing: { token_prices: { ...tokenPrices, long_context: { ...standard, max_prompt_tokens: 500_000 } } } }),
      buildModel('included', { billing: { token_prices: { batch_size: 0, default: { input_price: 0, output_price: 0 } } } }),
      buildModel('unknown'),
    ))

    const [tiered, flat, included, unknown] = getDashboardModels()
    expect(tiered?.upstream.billing?.tokenPrices).toEqual({
      batchSize: 500_000,
      default: { input: 2, output: 10, cacheRead: 0.175, cacheWrite: 2.5, maxPromptTokens: 272_000 },
      longContext: { input: 2, output: 15, cacheRead: 0.175, cacheWrite: 2.5, maxPromptTokens: 272_000 },
    })
    expect(flat?.upstream.billing?.tokenPrices?.longContext).toBeUndefined()
    expect(included?.upstream.billing?.tokenPrices?.default).toEqual({ input: 0, output: 0 })
    expect(unknown?.upstream.billing).toBeUndefined()
  })

  test.each([
    { batch_size: -1, default: { input_price: 0 } },
    { batch_size: 0, default: { input_price: 100 } },
    { batch_size: 1_000_000, default: { input_price: '100', output_price: 500 } },
    { batch_size: 1_000_000, default: { input_price: 100, output_price: Number.POSITIVE_INFINITY } },
    { batch_size: 1_000_000, default: { input_price: 0, output_price: -1 } },
    { batch_size: 1_000_000, default: null },
  ])('does not turn malformed billing into free pricing (%j)', (tokenPrices) => {
    const model = buildModel('malformed')
    model.billing = { token_prices: tokenPrices } as Model['billing']
    modelCache.cacheModels(buildModelsResponse(model))

    const [projected] = getDashboardModels()
    expect(projected?.id).toBe('malformed')
    expect(projected?.upstream.billing?.tokenPrices).toBeUndefined()
  })

  test('does not advertise a Messages strategy for an image-only model', () => {
    modelCache.cacheModels(buildModelsResponse(buildModel('gpt-image-2.5-flare', {
      supported_endpoints: ['/v1/images/generations', '/v1/images/edits'],
    })))

    expect(getDashboardModels()[0]).toMatchObject({
      upstream: { endpoints: ['/v1/images/generations', '/v1/images/edits'] },
      effective: {
        defaultMessagesStrategy: 'unavailable',
        messagesStructuredOutput: false,
        defaultResponsesStrategy: null,
      },
    })
  })

  test('discloses translated Responses without claiming native upstream support', () => {
    getCachedConfig().responsesChatCompletionsFallback = true
    getCachedConfig().responsesApiAutoContextManagement = true
    getCachedConfig().responsesApiContextManagementModels = ['gemini-test']
    const gemini = buildModel('gemini-test', {
      supported_endpoints: ['/chat/completions'],
    })
    gemini.capabilities.supports.reasoning_effort = ['low', 'high']
    modelCache.cacheModels(buildModelsResponse(gemini))
    expect(getDashboardModels()[0]).toMatchObject({
      upstream: { endpoints: ['/chat/completions'] },
      effective: {
        responsesAvailable: false,
        nativeResponsesAvailable: false,
        defaultResponsesStrategy: 'responses-chat-completions',
        messagesStructuredOutput: false,
        responsesParameterFilters: [],
        contextManagement: false,
      },
    })
    getCachedConfig().responsesChatCompletionsFallback = false
    expect(getDashboardModels()[0]?.effective.defaultResponsesStrategy).toBeNull()
  })

  test('keeps upstream metadata separate from proxy-effective behavior', () => {
    const native = buildModel('claude-sonnet-4.5', {
      supported_endpoints: ['/v1/messages', '/chat/completions'],
      capabilities: {
        ...buildModel('native').capabilities,
        supports: {
          tool_calls: true,
          parallel_tool_calls: true,
          structured_outputs: true,
        },
      },
    })
    const responses = buildGptModel('gpt-5.6-sol', {
      supported_endpoints: ['/responses'],
      capabilities: {
        ...buildGptModel('responses').capabilities,
        supports: {
          tool_calls: true,
          reasoning_effort: ['low', 'medium', 'high'],
          structured_outputs: true,
        },
      },
    })
    modelCache.cacheModels(buildModelsResponse(native, responses))

    const models = getDashboardModels()

    expect(models).toHaveLength(2)
    expect(models[0]).toMatchObject({
      id: 'claude-sonnet-4.5',
      upstream: {
        endpoints: ['/v1/messages', '/chat/completions'],
        capabilities: { supports: { structured_outputs: true } },
      },
      effective: {
        defaultMessagesStrategy: 'native-messages',
        outputConfig: false,
        nativeStructuredOutput: true,
      },
    })
    expect(models[1]).toMatchObject({
      id: 'gpt-5.6-sol',
      effective: {
        defaultMessagesStrategy: 'responses-api',
        responsesAvailable: true,
        responsesParameterFilters: ['temperature', 'top_p'],
      },
    })
  })

  test('reports Messages structured output only when the Messages strategy can serve it', () => {
    const chatOnly = buildModel('claude-chat-only', {
      supported_endpoints: ['/chat/completions'],
      capabilities: {
        ...buildModel('chat-only').capabilities,
        supports: { tool_calls: true, structured_outputs: true },
      },
    })
    modelCache.cacheModels(buildModelsResponse(chatOnly))
    const formatRequest = {
      model: chatOnly.id,
      max_tokens: 16,
      messages: [{ role: 'user' as const, content: 'hi' }],
      output_config: { format: { type: 'json_schema' as const, schema: { type: 'object' } } },
    }

    expect(resolveMessagesStrategyName(chatOnly, formatRequest)).toBe('chat-completions')
    expect(getDashboardModels()[0]?.effective).toMatchObject({
      nativeStructuredOutput: true,
      messagesStructuredOutput: false,
    })
  })

  test('reports no Messages structured output when the model rejects output_config', () => {
    // claude-sonnet-4.5 advertises structured_outputs, but its native
    // /v1/messages rejects the whole output_config field, so
    // sanitizeOutputConfig drops the format. The projection must say so.
    // Real records currently advertise structured_outputs: false for this
    // model; the combination is hypothetical and this pins the guard anyway.
    const rejecting = buildModel('claude-sonnet-4.5', {
      supported_endpoints: ['/v1/messages', '/chat/completions'],
      capabilities: {
        ...buildModel('rejecting').capabilities,
        supports: { tool_calls: true, structured_outputs: true },
      },
    })
    modelCache.cacheModels(buildModelsResponse(rejecting))
    const formatRequest = {
      model: rejecting.id,
      max_tokens: 16,
      messages: [{ role: 'user' as const, content: 'hi' }],
      output_config: { format: { type: 'json_schema' as const, schema: { type: 'object' } } },
    }

    expect(resolveMessagesStrategyName(rejecting, formatRequest)).toBe('chat-completions')
    expect(getDashboardModels()[0]?.effective).toMatchObject({
      outputConfig: false,
      nativeStructuredOutput: true,
      messagesStructuredOutput: false,
    })
  })

  test('projects only allowlisted upstream model metadata', () => {
    const model = buildGptModel('gpt-5.6-sol', {
      supported_endpoints: ['/responses'],
      policy: { state: 'enabled', terms: 'standard' },
    })
    Object.assign(model.capabilities as unknown as Record<string, unknown>, {
      signed_url: 'https://example.invalid/model?token=secret',
    })
    Object.assign(model.capabilities.limits as unknown as Record<string, unknown>, {
      secret_limit: 'must-not-leak',
    })
    Object.assign(model.policy as unknown as Record<string, unknown>, {
      internal_secret: 'must-not-leak',
    })
    modelCache.cacheModels(buildModelsResponse(model))

    const json = JSON.stringify(getDashboardModels())

    expect(json).not.toContain('signed_url')
    expect(json).not.toContain('secret_limit')
    expect(json).not.toContain('internal_secret')
    expect(json).not.toContain('token=secret')
    expect(json).toContain('max_context_window_tokens')
  })

  test('keeps sparse upstream model metadata readable', () => {
    const model = buildModel('text-embedding-3-small')
    delete (model.capabilities as Partial<Model['capabilities']>).limits
    delete (model.capabilities as Partial<Model['capabilities']>).supports
    modelCache.cacheModels(buildModelsResponse(model))

    const [projected] = getDashboardModels()
    expect(projected).toMatchObject({
      id: 'text-embedding-3-small',
      upstream: { endpoints: [] },
      effective: {
        toolCalls: false,
        vision: false,
        adaptiveThinking: false,
        reasoningEffort: [],
      },
    })
    expect(projected?.upstream.capabilities.limits).toBeDefined()
    expect(projected?.upstream.capabilities.supports).toBeDefined()
  })
})

describe('dashboard behavior introspection', () => {
  test('reads current config and runtime effect counters through real resolvers', () => {
    Object.assign(getCachedConfig(), {
      compactUseSmallModel: true,
      smallModel: 'claude-haiku-4.5',
      modelRewrites: [{ from: 'claude-*', to: 'claude-sonnet-4.5' }],
      overloadFallbacks: { 'claude-sonnet-4.5': 'gpt-5.6-sol' },
      responsesApiAutoContextManagement: true,
      responsesApiContextManagementModels: ['gpt-5.6-sol'],
    })
    runtimeStore.requests.start({
      requestId: 'effect-request',
      method: 'POST',
      endpoint: '/v1/responses',
    })
    runtimeStore.requests.recordEffect('effect-request', 'responses.parameter_filter', 3)

    const behavior = getDashboardBehavior()

    expect(behavior.modelRouting).toMatchObject({
      rewrites: [{ from: 'claude-*', to: 'claude-sonnet-4.5' }],
      compact: { enabled: true, smallModel: 'claude-haiku-4.5' },
      overloadFallbacks: { 'claude-sonnet-4.5': 'gpt-5.6-sol' },
    })
    expect(behavior.contextManagement).toMatchObject({
      enabled: true,
      models: ['gpt-5.6-sol'],
    })
    expect(behavior.effects.find(effect => effect.id === 'responses.parameter_filter'))
      .toMatchObject({ count: 3 })
  })
})

const M365_CATALOG_WITHOUT_OPUS_5_5 = {
  ...M365_MODELS,
  data: M365_MODELS.data.filter(model => model.id !== 'claude-opus-5.5'),
}

describe.each([
  { name: 'a configured override', catalog: M365_MODELS, modelFallback: { claudeOpus: 'claude-opus-override' } },
  { name: 'a catalog without the current default', catalog: M365_CATALOG_WITHOUT_OPUS_5_5, modelFallback: undefined },
])('dashboard family fallbacks on M365 with $name', ({ catalog, modelFallback }) => {
  test('show the family rewrite requests actually get', () => {
    getCachedConfig().modelFallback = modelFallback
    const runtime = createAccountRuntime('m365', { upstream: 'm365' })
    runtime.models.cacheModels(catalog)

    runWithAccountRuntime(runtime, () => {
      const { familyFallbacks } = getDashboardBehavior().modelRouting
      expect(familyFallbacks).toEqual({
        claudeOpus: rewriteModel('claude-opus-4-1').model,
        claudeSonnet: rewriteModel('claude-sonnet-4-1').model,
        claudeHaiku: rewriteModel('claude-haiku-4-1').model,
      })
    })
  })
})

describe('dashboard account projection', () => {
  test('projects concurrent account identity, tenant, auth, and quota without tokens', async () => {
    const personal = accountRuntime('personal', 'github-personal', 'copilot-personal', 'alice')
    const work = accountRuntime('work', 'github-work', 'copilot-work', 'bob', 'company.ghe.com')
    const cache = new DashboardQuotaCache(async () => ({
      ...quotaUsageFixture(),
      copilot_plan: authStore.githubToken === 'github-personal'
        ? 'personal-plan'
        : 'work-plan',
    }))
    await Promise.all([
      runWithAccountRuntime(personal, () => cache.refresh()),
      runWithAccountRuntime(work, () => cache.refresh()),
    ])

    const [personalView, workView] = await Promise.all([
      getDashboardAccount({
        name: 'personal',
        hostname: 'personal.localhost',
        isDefault: true,
        runtime: personal,
      }, cache),
      getDashboardAccount({
        name: 'work',
        hostname: 'work.localhost',
        isDefault: false,
        runtime: work,
      }, cache),
    ])

    expect(personalView).toMatchObject({
      name: 'personal',
      hostname: 'personal.localhost',
      isDefault: true,
      tenant: 'github.com',
      github: { status: 'ok', login: 'alice' },
      copilot: { status: 'ok', modelsLoaded: true },
      quota: { plan: 'personal-plan' },
    })
    expect(workView).toMatchObject({
      name: 'work',
      hostname: 'work.localhost',
      isDefault: false,
      tenant: 'company.ghe.com',
      github: { status: 'ok', login: 'bob' },
      copilot: { status: 'ok', modelsLoaded: true },
      quota: { plan: 'work-plan' },
    })
    const json = JSON.stringify([personalView, workView])
    expect(json).not.toContain('github-personal')
    expect(json).not.toContain('github-work')
    expect(json).not.toContain('copilot-personal')
    expect(json).not.toContain('copilot-work')
  })
})

describe('DashboardQuotaCache', () => {
  test('coalesces refreshes and exposes only quota/reset fields', async () => {
    let calls = 0
    let now = 1_000
    const usage: CopilotUsageResponse = {
      access_type_sku: 'sku',
      analytics_tracking_id: 'must-not-leak',
      assigned_date: '2026-08-01',
      can_signup_for_limited: false,
      chat_enabled: true,
      copilot_plan: 'individual',
      organization_login_list: [{ secret: true }],
      organization_list: [{ secret: true }],
      quota_reset_date: '2026-09-01',
      quota_snapshots: {
        chat: quota(100, 80),
        completions: quota(200, 150),
        premium_interactions: quota(300, 250),
      },
    }
    const cache = new DashboardQuotaCache(
      async () => {
        calls++
        await Promise.resolve()
        return usage
      },
      () => now,
      60_000,
    )

    const [first, second] = await Promise.all([cache.get(), cache.get()])

    expect(calls).toBe(1)
    expect(first).toEqual(second)
    expect(first).toMatchObject({
      status: 'ok',
      resetDate: '2026-09-01',
      premiumInteractions: { entitlement: 300, remaining: 250 },
    })
    expect(JSON.stringify(first)).not.toContain('must-not-leak')
    expect(JSON.stringify(first)).not.toContain('organization')

    now += 30_000
    await cache.get()
    expect(calls).toBe(1)
  })

  test('does not expose a removed account quota when its name is reused', async () => {
    const previous = createAccountRuntime('work', { githubToken: 'previous-identity' })
    const replacement = createAccountRuntime('work', { githubToken: 'replacement-identity' })
    const cache = new DashboardQuotaCache(async () => {
      if (authStore.githubToken === 'replacement-identity')
        throw new Error('Replacement quota unavailable')
      return { ...quotaUsageFixture(), copilot_plan: 'previous-plan' }
    })

    await runWithAccountRuntime(previous, () => cache.get())
    expect(await runWithAccountRuntime(replacement, () => cache.get()))
      .toEqual({ status: 'unavailable' })
  })

  test('a removed account in-flight quota cannot replace its same-name successor', async () => {
    const previous = createAccountRuntime('work', { githubToken: 'previous-identity' })
    const replacement = createAccountRuntime('work', { githubToken: 'replacement-identity' })
    const delayed = Promise.withResolvers<CopilotUsageResponse>()
    const cache = new DashboardQuotaCache(async () => {
      if (authStore.githubToken === 'previous-identity')
        return delayed.promise
      return { ...quotaUsageFixture(), copilot_plan: 'replacement-plan' }
    })

    const oldLoad = runWithAccountRuntime(previous, () => cache.get())
    const newLoad = runWithAccountRuntime(replacement, () => cache.get())
    delayed.resolve({ ...quotaUsageFixture(), copilot_plan: 'previous-plan' })

    expect(await oldLoad).toMatchObject({ plan: 'previous-plan' })
    expect(await newLoad).toMatchObject({ plan: 'replacement-plan' })
    expect(await runWithAccountRuntime(replacement, () => cache.get()))
      .toMatchObject({ plan: 'replacement-plan' })
  })

  test('caches an unavailable result instead of retrying on every poll', async () => {
    let calls = 0
    let now = 1_000
    const cache = new DashboardQuotaCache(
      () => {
        calls++
        return Promise.reject(new Error('raw secret failure'))
      },
      () => now,
      60_000,
    )

    expect(await cache.get()).toEqual({ status: 'unavailable' })
    now += 5_000
    expect(await cache.get()).toEqual({ status: 'unavailable' })
    expect(calls).toBe(1)
  })

  test('retains the last safe quota projection when a refresh fails', async () => {
    let calls = 0
    let now = 1_000
    const usage = quotaUsageFixture()
    const cache = new DashboardQuotaCache(
      () => {
        calls++
        return calls === 1
          ? Promise.resolve(usage)
          : Promise.reject(new Error('raw secret failure'))
      },
      () => now,
      60_000,
    )

    const current = await cache.get()
    now += 60_001
    const stale = await cache.get()

    expect(current.status).toBe('ok')
    expect(stale).toEqual({ ...current, status: 'stale' })
    expect(JSON.stringify(stale)).not.toContain('raw secret failure')
  })

  test('force refresh bypasses the TTL and retains the last safe projection on failure', async () => {
    let calls = 0
    const cache = new DashboardQuotaCache(
      () => {
        calls++
        return calls === 1
          ? Promise.resolve(quotaUsageFixture())
          : Promise.reject(new Error('raw secret failure'))
      },
      () => 1_000,
      60_000,
    )

    const current = await cache.get()
    const stale = await cache.refresh()

    expect(calls).toBe(2)
    expect(stale).toEqual({ ...current, status: 'stale' })
    expect(JSON.stringify(stale)).not.toContain('raw secret failure')
  })

  test('times out a hung refresh and allows a later poll to recover', async () => {
    let calls = 0
    let now = 1_000
    const cache = new DashboardQuotaCache(
      (signal) => {
        calls++
        if (calls > 1)
          return Promise.resolve(quotaUsageFixture())
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      },
      () => now,
      60_000,
      5,
    )

    expect(await cache.get()).toEqual({ status: 'unavailable' })
    now += 60_001
    expect(await cache.get()).toMatchObject({ status: 'ok', plan: 'individual' })
    expect(calls).toBe(2)
  })
})

test('upstream queue exposes a bounded read-only activity snapshot', () => {
  const queue = new UpstreamRequestQueue({ concurrency: 3, maxQueueDepth: 7 })

  expect(queue.snapshot()).toEqual({
    active: 0,
    concurrency: 3,
    pending: 0,
    maxPending: 7,
    accountCooldown: false,
    modelCooldowns: 0,
  })
})

test('upstream queue records recovery effects without relying on its logger', async () => {
  runtimeStore.requests.start({
    requestId: 'queue-observed',
    method: 'POST',
    endpoint: '/v1/responses',
  })
  const queue = new UpstreamRequestQueue({
    concurrency: 1,
    maxRetries: 1,
    baseDelayMs: 0,
    maxDelayMs: 1,
    maxQueueDepth: 1,
    recoveryBudgetMs: 1_000,
  }, {
    logger: { warn() {} },
    random: () => 0,
    sleep: async () => {},
  })
  let attempts = 0
  const result = await queue.dispatch(
    async () => {
      attempts++
      return attempts === 1
        ? new Response('', { status: 529, headers: { 'retry-after': '0' } })
        : new Response('', { status: 200 })
    },
    {
      url: 'https://example.invalid/responses',
      retryable: 'capacity',
      effectiveModel: 'gpt-5.6-sol',
      recovery: {
        requestId: 'queue-observed',
        retryCount: 0,
      },
    },
  )
  result.release()

  expect(runtimeStore.requests.summary().effectCounts).toMatchObject({
    'recovery.cooldown': 1,
    'recovery.retry': 1,
  })
})

test('retry exhaustion is not projected as recovery budget exhaustion', async () => {
  runtimeStore.requests.start({
    requestId: 'retry-limit-observed',
    method: 'POST',
    endpoint: '/v1/responses',
  })
  const events: Array<RecoveryEvent> = []
  const queue = new UpstreamRequestQueue({
    concurrency: 1,
    maxRetries: 0,
    baseDelayMs: 0,
    maxDelayMs: 1,
    maxQueueDepth: 1,
    recoveryBudgetMs: 1_000,
  }, {
    logger: {
      info(_message, fields) {
        events.push(fields)
      },
      warn() {},
    },
  })

  const result = await queue.dispatch(
    async () => new Response('', { status: 500 }),
    {
      url: 'https://example.invalid/responses',
      retryable: true,
      recovery: {
        requestId: 'retry-limit-observed',
        retryCount: 0,
      },
    },
  )
  result.release()

  expect(events).toContainEqual(expect.objectContaining({
    event: 'budget',
    decision: 'retry-limit',
  }))
  expect(runtimeStore.requests.summary().effectCounts['recovery.budget_exhausted'])
    .toBeUndefined()
})

test('a server delay beyond the recovery budget remains budget exhaustion', async () => {
  runtimeStore.requests.start({
    requestId: 'budget-exhausted-observed',
    method: 'POST',
    endpoint: '/v1/responses',
  })
  const queue = new UpstreamRequestQueue({
    concurrency: 1,
    maxRetries: 1,
    baseDelayMs: 0,
    maxDelayMs: 1,
    maxQueueDepth: 1,
    recoveryBudgetMs: 1_000,
  }, {
    logger: { warn() {} },
  })

  const result = await queue.dispatch(
    async () => new Response('', {
      status: 500,
      headers: { 'retry-after': '1' },
    }),
    {
      url: 'https://example.invalid/responses',
      retryable: true,
      recovery: {
        requestId: 'budget-exhausted-observed',
        retryCount: 0,
      },
    },
  )
  result.release()

  expect(runtimeStore.requests.summary().effectCounts['recovery.budget_exhausted'])
    .toBe(1)
})

function quota(entitlement: number, remaining: number) {
  return {
    entitlement,
    overage_count: 0,
    overage_permitted: false,
    percent_remaining: remaining / entitlement * 100,
    quota_id: 'quota-id',
    quota_remaining: remaining,
    remaining,
    unlimited: false,
  }
}

function quotaUsageFixture(): CopilotUsageResponse {
  return {
    access_type_sku: 'sku',
    analytics_tracking_id: 'must-not-leak',
    assigned_date: '2026-08-01',
    can_signup_for_limited: false,
    chat_enabled: true,
    copilot_plan: 'individual',
    organization_login_list: [],
    organization_list: [],
    quota_reset_date: '2026-09-01',
    quota_snapshots: {
      chat: quota(100, 80),
      completions: quota(200, 150),
      premium_interactions: quota(300, 250),
    },
  }
}

function accountRuntime(
  name: string,
  githubToken: string,
  copilotToken: string,
  login: string,
  gheDomain?: string,
): AccountRuntime {
  const runtime = createAccountRuntime(name)
  runtime.auth.githubToken = githubToken
  runtime.auth.copilotToken = copilotToken
  runtime.auth.githubLogin = login
  runtime.auth.githubValidatedAt = Date.now()
  runtime.auth.copilotTokenExpiresAt = Date.now() + 60_000
  runtime.auth.copilotTokenLastRefreshAt = Date.now()
  runtime.auth.copilotTokenLastRefreshSucceeded = true
  runtime.auth.gheDomain = gheDomain
  runtime.models.cacheModels(buildModelsResponse(buildGptModel(`${name}-model`)))
  return runtime
}
