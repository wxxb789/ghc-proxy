import type { Plugin } from 'vite'
import type {
  AccountsResponse,
  BehaviorResponse,
  DashboardAccount,
  DashboardModel,
  M365Response,
  ModelsResponse,
  ObservedRequest,
  OverviewResponse,
  RequestsResponse,
} from '../src/slices/dashboard/contract.ts'

type MockScenario = 'default' | 'legacy' | 'm365' | 'fault' | 'busy'

const startedAt = new Date(Date.now() - 4 * 3_600_000).toISOString()
let seq = 1

function envelope() {
  return { schemaVersion: 1 as const, generatedAt: new Date().toISOString() }
}

function mockQuota(remaining = 812) {
  return {
    status: 'ok' as const,
    fetchedAt: new Date(Date.now() - 45_000).toISOString(),
    plan: 'enterprise',
    resetDate: '2027-01-01',
    premiumInteractions: {
      entitlement: 1000,
      remaining,
      percentRemaining: (remaining / 1000) * 100,
      unlimited: false,
      overagePermitted: true,
    },
    chat: { entitlement: 0, remaining: 0, percentRemaining: 100, unlimited: true, overagePermitted: false },
    completions: { entitlement: 0, remaining: 0, percentRemaining: 100, unlimited: true, overagePermitted: false },
  }
}

function mockModels(): DashboardModel[] {
  const baseCaps = {
    limits: { max_context_window_tokens: 200_000, max_prompt_tokens: 168_000, max_output_tokens: 64_000 },
    supports: { tool_calls: true, vision: true, reasoning_effort: ['low', 'medium', 'high'] },
  }
  return [
    {
      id: 'claude-opus-5.5',
      name: 'Claude Opus 5.5',
      vendor: 'Anthropic',
      version: '2026-09-01',
      preview: false,
      pickerEnabled: true,
      upstream: {
        endpoints: ['/v1/messages', '/chat/completions'],
        capabilities: baseCaps,
        billing: { tokenPrices: { batchSize: 1_000_000, default: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } },
      },
      effective: {
        defaultMessagesStrategy: 'native-messages',
        nativeMessagesAvailable: true,
        responsesAvailable: false,
        nativeResponsesAvailable: false,
        defaultResponsesStrategy: null,
        outputConfig: true,
        nativeStructuredOutput: true,
        messagesStructuredOutput: true,
        toolCalls: true,
        vision: true,
        adaptiveThinking: true,
        reasoningEffort: ['low', 'medium', 'high'],
        responsesParameterFilters: [],
        contextManagement: true,
        chatTokenParameter: 'max_tokens',
      },
    },
    {
      id: 'gpt-5.4',
      name: 'GPT-5.4',
      vendor: 'OpenAI',
      version: '2026-10-15',
      preview: false,
      pickerEnabled: true,
      upstream: {
        endpoints: ['/responses', '/chat/completions'],
        capabilities: {
          limits: { max_context_window_tokens: 400_000, max_prompt_tokens: 272_000, max_output_tokens: 128_000 },
          supports: { tool_calls: true, vision: true, structured_outputs: true, reasoning_effort: ['low', 'medium', 'high'] },
        },
        billing: { tokenPrices: { batchSize: 1_000_000, default: { input: 2, output: 10, maxPromptTokens: 272_000 }, longContext: { input: 4, output: 15 } } },
      },
      effective: {
        defaultMessagesStrategy: 'responses-translation',
        nativeMessagesAvailable: false,
        responsesAvailable: true,
        nativeResponsesAvailable: true,
        defaultResponsesStrategy: 'responses-passthrough',
        outputConfig: true,
        nativeStructuredOutput: true,
        messagesStructuredOutput: true,
        toolCalls: true,
        vision: true,
        adaptiveThinking: false,
        reasoningEffort: ['low', 'medium', 'high'],
        responsesParameterFilters: ['reasoning.summary'],
        contextManagement: true,
        chatTokenParameter: 'max_completion_tokens',
      },
    },
    {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      vendor: 'Google',
      version: '2026-11-01',
      preview: true,
      pickerEnabled: true,
      upstream: {
        endpoints: ['/chat/completions'],
        capabilities: {
          limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 900_000, max_output_tokens: 65_536 },
          supports: { tool_calls: true, vision: true },
        },
        billing: { tokenPrices: { batchSize: 0, default: { input: 0 } } },
      },
      effective: {
        defaultMessagesStrategy: 'chat-completions',
        nativeMessagesAvailable: false,
        responsesAvailable: true,
        nativeResponsesAvailable: false,
        defaultResponsesStrategy: 'responses-chat-completions',
        outputConfig: false,
        nativeStructuredOutput: false,
        messagesStructuredOutput: false,
        toolCalls: true,
        vision: true,
        adaptiveThinking: false,
        reasoningEffort: [],
        responsesParameterFilters: [],
        contextManagement: false,
        chatTokenParameter: 'max_tokens',
      },
    },
  ]
}

function mockAccounts(scenario: MockScenario): AccountsResponse {
  const personal: DashboardAccount = {
    name: 'personal',
    hostname: 'personal.localhost',
    isDefault: true,
    upstream: 'github',
    tenant: 'github.com',
    github: { status: 'ok', login: 'octocat', lastValidatedAt: new Date(Date.now() - 120_000).toISOString(), accountType: 'enterprise' },
    copilot: { status: 'ok', modelsLoaded: true, expiresAt: new Date(Date.now() + 1_500_000).toISOString(), lastRefreshAt: new Date(Date.now() - 60_000).toISOString(), lastRefreshSucceeded: true },
    quota: mockQuota(812),
  }
  if (scenario === 'legacy') {
    return { ...envelope(), baseHostname: 'localhost', defaultAccount: 'default', routingEnabled: false, accounts: [{ ...personal, name: 'default', hostname: 'default-account.localhost' }] }
  }
  const work: DashboardAccount = {
    ...personal,
    name: 'work',
    hostname: 'work.localhost',
    isDefault: false,
    tenant: 'company.ghe.com',
    github: { status: 'ok', login: 'octo-work', lastValidatedAt: new Date(Date.now() - 90_000).toISOString(), accountType: 'business' },
    quota: mockQuota(420),
  }
  const accounts = [personal, work]
  if (scenario === 'm365') {
    accounts.push({
      name: 'm365',
      hostname: 'm365.localhost',
      isDefault: false,
      upstream: 'm365',
      tenant: 'contoso.onmicrosoft.com',
      identity: 'user@contoso.com',
      github: { status: 'ok', accountType: 'enterprise' },
      copilot: { status: 'ok', modelsLoaded: true, expiresAt: new Date(Date.now() + 2_400_000).toISOString(), lastRefreshAt: new Date(Date.now() - 30_000).toISOString(), lastRefreshSucceeded: true },
      quota: { status: 'not_applicable' },
    })
  }
  return { ...envelope(), baseHostname: 'localhost', defaultAccount: 'personal', routingEnabled: true, accounts }
}

function mockOverview(scenario: MockScenario): OverviewResponse {
  const tick = seq++
  const busy = scenario === 'busy'
  return {
    ...envelope(),
    status: scenario === 'fault' ? 'degraded' : 'ok',
    version: '0.13.4-mock',
    startedAt,
    uptimeMs: Date.now() - Date.parse(startedAt),
    auth: {
      upstream: scenario === 'm365' ? 'm365' : 'github',
      github: { status: 'ok', login: 'octocat', lastValidatedAt: new Date(Date.now() - 120_000).toISOString(), accountType: 'enterprise' },
      copilot: { status: 'ok', modelsLoaded: true, expiresAt: new Date(Date.now() + 1_500_000).toISOString(), lastRefreshAt: new Date(Date.now() - 45_000).toISOString(), lastRefreshSucceeded: true },
      accounts: scenario === 'legacy'
        ? { currentAccount: 'default', defaultAccount: 'default', totalAccounts: 1 }
        : { currentAccount: 'work', defaultAccount: 'personal', totalAccounts: scenario === 'm365' ? 3 : 2 },
    },
    quota: scenario === 'm365' ? { status: 'not_applicable' } : mockQuota(Math.max(100, 812 - (tick % 12))),
    activity: {
      activeRequests: busy ? 3 + (tick % 3) : tick % 2,
      recentRequests: 48,
      started: 1200 + tick * 2,
      completed: 1140 + tick * 2,
      failed: scenario === 'fault' ? 14 : 3,
      aborted: 18,
      upstreamQueue: { active: busy ? 3 : tick % 2, concurrency: 8, pending: busy ? 2 : 0, maxPending: 64, accountCooldown: false, modelCooldowns: scenario === 'fault' ? 1 : 0 },
    },
  }
}

function mockRequests(scenario: MockScenario): RequestsResponse {
  const now = Date.now()
  const active: ObservedRequest[] = scenario === 'busy'
    ? [
        {
          requestId: 'req-live-1',
          method: 'POST',
          endpoint: '/v1/messages',
          state: 'streaming',
          startedAt: new Date(now - 3_400).toISOString(),
          durationMs: 3_400,
          accountName: 'work',
          requestedModel: 'claude-opus-5-5',
          effectiveModel: 'claude-opus-5.5',
          selectedStrategy: 'native-messages',
          modelTransforms: [{ from: 'claude-opus-5-5', to: 'claude-opus-5.5', tag: 'auto-correct' }],
          effects: [{ id: 'strategy.native_messages', count: 1 }],
        },
      ]
    : []
  const recent: ObservedRequest[] = [
    {
      requestId: 'req-mock-001',
      method: 'POST',
      endpoint: '/v1/messages',
      state: 'completed',
      startedAt: new Date(now - 25_000).toISOString(),
      durationMs: 2_840,
      status: 200,
      accountName: 'work',
      requestedModel: 'claude-opus',
      effectiveModel: 'claude-opus-5.5',
      selectedStrategy: 'native-messages',
      modelTransforms: [{ from: 'claude-opus', to: 'claude-opus-5.5', tag: 'family-fallback' }],
      effects: [{ id: 'strategy.native_messages', count: 1 }, { id: 'context.auto_compact', count: 1 }],
    },
    {
      requestId: 'req-mock-002',
      method: 'POST',
      endpoint: '/v1/responses',
      state: 'completed',
      startedAt: new Date(now - 68_000).toISOString(),
      durationMs: 4_120,
      status: 200,
      accountName: 'personal',
      requestedModel: 'gpt-5.4',
      effectiveModel: 'gpt-5.4',
      selectedStrategy: 'responses-passthrough',
      modelTransforms: [],
      effects: [{ id: 'params.responses_filter', count: 1 }],
    },
    {
      requestId: 'req-mock-003',
      method: 'POST',
      endpoint: '/v1/chat/completions',
      state: 'failed',
      startedAt: new Date(now - 140_000).toISOString(),
      durationMs: 1_950,
      status: 502,
      accountName: 'work',
      requestedModel: 'gemini-4-neon',
      effectiveModel: 'gemini-4-neon',
      selectedStrategy: 'chat-completions',
      errorSummary: 'Upstream HTTP 502 Bad Gateway',
      modelTransforms: [],
      effects: [{ id: 'recovery.retry', count: 2 }],
    },
    {
      requestId: 'req-mock-004',
      method: 'POST',
      endpoint: '/v1/messages',
      state: 'aborted',
      startedAt: new Date(now - 230_000).toISOString(),
      durationMs: 6_210,
      status: 200,
      accountName: 'personal',
      requestedModel: 'claude-opus-5.5',
      effectiveModel: 'claude-opus-5.5',
      selectedStrategy: 'native-messages',
      modelTransforms: [],
      effects: [],
    },
  ]
  return {
    ...envelope(),
    capacity: 256,
    active,
    recent,
    totals: { started: 1200, completed: 1140, failed: 3, aborted: 18 },
    effectCounts: { 'recovery.retry': 2, 'context.auto_compact': 1 },
  }
}

function mockBehavior(): BehaviorResponse {
  return {
    ...envelope(),
    modelRouting: {
      rewrites: [{ from: 'claude-opus', to: 'claude-opus-5.5' }],
      autoCorrect: { enabled: true },
      compact: { enabled: false },
      familyFallbacks: { claudeOpus: 'claude-opus-5.5', claudeSonnet: 'claude-sonnet-5', claudeHaiku: 'claude-haiku-4.5' },
      overloadFallbacks: {},
    },
    strategies: { messages: ['native-messages', 'responses-translation', 'chat-completions'], responses: ['responses-passthrough', 'responses-chat-completions'], chatCompletions: ['chat-completions'] },
    parameterHandling: { responsesFiltersReplaceDefault: false, responsesFilters: [{ models: ['gpt-5.4'], params: ['reasoning.summary'] }], responsesOutputTokenFloor: 16, chatMaxCompletionTokenModels: ['gpt-5.4'] },
    contextManagement: { enabled: true, models: ['claude-opus-5.5'], autoCompactInput: true, defaultCompactThreshold: 0.8 },
    toolCompatibility: { responsesChatCompletionsFallback: true, functionApplyPatch: true, remoteResponsesImageUrlsRejected: true, unresolvableResponsesItemsFiltered: true },
    effects: [
      { id: 'strategy.native_messages', category: 'Strategy', label: 'Native Messages selected', count: 34 },
      { id: 'context.auto_compact', category: 'Context', label: 'Auto-compacted prompt', count: 4 },
      { id: 'params.responses_filter', category: 'Parameters', label: 'Filtered unsupported Responses parameter', count: 12 },
      { id: 'recovery.retry', category: 'Recovery', label: 'Upstream retry', count: 2 },
    ],
  }
}

function mockM365(scenario: MockScenario): M365Response {
  const base: M365Response = {
    ...envelope(),
    registered: false,
    endpoint: 'https://sbt.example.test/api/v1/llmapi',
    endpoints: ['https://sbt.example.test/api/v1/llmapi'],
    modelCount: 0,
    models: [],
    routing: [],
    onboarding: { status: 'available' },
  }
  if (scenario !== 'm365')
    return base
  return {
    ...base,
    registered: true,
    hostname: 'm365.localhost',
    account: 'home-account-id-1234567890',
    username: 'user@contoso.com',
    tenant: 'contoso.onmicrosoft.com',
    tokenExpiresAt: new Date(Date.now() + 2_400_000).toISOString(),
    modelCount: 2,
    models: ['claude-opus-5.5', 'gpt-5.4'],
    availability: { status: 'ready', updatedAt: Date.now() },
    routing: [
      { target: 'personal', hostname: 'personal.localhost', kind: 'github', isDefault: true },
      { target: 'work', hostname: 'work.localhost', kind: 'github', isDefault: false },
      { target: 'm365', hostname: 'm365.localhost', kind: 'm365', isDefault: false },
    ],
    client: { baseUrl: 'http://m365.localhost:4141', model: 'claude-opus-5.5' },
  }
}

function parseScenario(value: string | undefined): MockScenario {
  if (value === 'legacy' || value === 'm365' || value === 'fault' || value === 'busy')
    return value
  return 'default'
}

/** Optional Vite dev middleware (`UI_MOCK=1` or `UI_MOCK=busy|legacy|m365|fault`). */
export function dashboardMockPlugin(mode: string | undefined): Plugin | null {
  if (!mode || mode === '0' || mode === 'false')
    return null
  const scenario = parseScenario(mode)
  return {
    name: 'ghc-proxy-dashboard-mock',
    configureServer(server) {
      server.middlewares.use('/dashboard/api', (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const path = url.pathname
        const send = (status: number, body: unknown) => {
          res.statusCode = status
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify(body))
        }
        if (scenario === 'fault' && path === '/models')
          return send(502, { error: { message: 'Simulated upstream models catalog failure' } })
        if (path === '/overview')
          return send(200, mockOverview(scenario))
        if (path === '/accounts')
          return send(200, mockAccounts(scenario))
        if (path === '/m365')
          return send(200, mockM365(scenario))
        if (path === '/models') {
          const accounts = mockAccounts(scenario).accounts
          const requested = url.searchParams.get('target')
          const target = accounts.find(item => item.name === requested) ?? accounts[0]!
          const payload: ModelsResponse = {
            ...envelope(),
            target: { name: target.name, hostname: target.hostname, upstream: target.upstream, current: target.name === 'work' || accounts.length === 1 },
            targets: accounts.map(item => ({ name: item.name, hostname: item.hostname, upstream: item.upstream, isDefault: item.isDefault, current: item.name === 'work' || accounts.length === 1 })),
            models: mockModels(),
          }
          return send(200, payload)
        }
        if (path === '/behavior')
          return send(200, mockBehavior())
        if (path === '/requests')
          return send(200, mockRequests(scenario))
        if (req.method === 'POST' && path === '/refresh')
          return send(200, { ...envelope(), status: 'ok', accounts: [] })
        if (req.method === 'POST' && path === '/m365/probe')
          return send(200, { ...envelope(), platformSupported: true, brokerAvailable: true, accountCount: 1, accounts: [] })
        next()
      })
    },
  }
}
