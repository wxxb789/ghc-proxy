import type { CapiChatCompletionResponse } from '~/core/capi'
import type { Model, ResponsesResult } from '~/types'
import type { AnthropicResponse } from '~/types/anthropic'

import { afterEach, beforeEach, setSystemTime } from 'bun:test'

import { getCachedConfig } from '~/lib/config'
import { authStore, getCurrentAccountRuntime, modelCache, rebindAccountTarget, runtimeStore } from '~/state'
import {
  buildModel,
  buildModelsResponse,
  buildResponsesResult,
  clearConfig,
  restoreStateSnapshot,
  saveStateSnapshot,
  setupDefaultTestState,
} from '../helpers'

export { createFakeRouteTarget, stubCurrentTarget } from './fake-target'
export type { TargetOpOverrides } from './fake-target'

export interface RouteHarnessOptions {
  resetRequests?: boolean
}

export function useRouteTestHarness(options: RouteHarnessOptions = {}): void {
  const stateSnapshot = saveStateSnapshot()
  const originalConfig = structuredClone(getCachedConfig())

  beforeEach(() => {
    setupDefaultTestState()
    authStore.showToken = false
    authStore.upstreamTimeoutSeconds = undefined
    clearConfig()
    rebindAccountTarget(getCurrentAccountRuntime())
    if (options.resetRequests) {
      runtimeStore.requests.reset()
    }
  })

  afterEach(() => {
    restoreStateSnapshot(stateSnapshot)
    rebindAccountTarget(getCurrentAccountRuntime())
    setSystemTime()
    clearConfig()
    Object.assign(getCachedConfig(), structuredClone(originalConfig))
    if (options.resetRequests) {
      runtimeStore.requests.reset()
    }
  })
}

export function postJson(
  app: { handle: (request: Request) => Response | Promise<Response> },
  path: string,
  body: unknown,
  headers?: Record<string, string>,
): Promise<Response> | Response {
  const url = path.startsWith('http://') || path.startsWith('https://') ? path : `http://localhost${path}`
  return app.handle(new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
}

export function getJson(
  app: { handle: (request: Request) => Response | Promise<Response> },
  path: string,
  headers?: Record<string, string>,
): Promise<Response> | Response {
  const url = path.startsWith('http://') || path.startsWith('https://') ? path : `http://localhost${path}`
  return app.handle(new Request(url, { method: 'GET', headers }))
}

export function buildAnthropicReply(
  model = 'claude-sonnet-4.5',
  text = 'ok',
  overrides: Partial<AnthropicResponse> = {},
): AnthropicResponse {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    model,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
    ...overrides,
  }
}

export function buildChatReply(
  model = 'gpt-4.1',
  content: string | null = 'ok',
  overrides: Partial<CapiChatCompletionResponse> = {},
): CapiChatCompletionResponse {
  return {
    id: 'chat_1',
    object: 'chat.completion',
    created: 1,
    model,
    choices: [{
      index: 0,
      finish_reason: 'stop',
      logprobs: null,
      message: { role: 'assistant', content },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    ...overrides,
  }
}

export function buildCompletedResponse(
  model = 'gpt-5',
  text = 'ok',
  overrides: Partial<ResponsesResult> = {},
): ResponsesResult {
  return buildResponsesResult({
    id: 'resp_1',
    model,
    status: 'completed',
    output: [{
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    }],
    output_text: text,
    usage: null,
    ...overrides,
  })
}

export function cacheModels(...models: Array<Model>): void {
  modelCache.cacheModels(buildModelsResponse(...models))
}

export function buildModelWithEndpoints(
  id: string,
  endpoints: Array<string>,
  mutate?: (model: Model) => void,
): Model {
  const model = buildModel(id, { supported_endpoints: endpoints })
  mutate?.(model)
  return model
}
