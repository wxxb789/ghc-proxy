import type { CapiChatCompletionChunk, CapiChatCompletionResponse } from '~/core/capi'
import type { Model, ResponseStreamEvent } from '~/types'

import { afterEach } from 'bun:test'

import { getCachedConfig } from '~/lib/config'
import { createServer } from '~/server'
import { modelCache, resetAccountRuntimes } from '~/state'
import { buildModel, buildModelsResponse, parseSse } from '../helpers'
import { useRouteTestHarness } from './route-harness'

export function useResponsesBridgeHarness(): void {
  useRouteTestHarness({ resetRequests: true })
  afterEach(() => resetAccountRuntimes())
}

export function enableResponsesBridge(): void {
  getCachedConfig().responsesChatCompletionsFallback = true
}

export function cacheChatOnlyModel(id = 'chat-only', overrides: Partial<Model> = {}): Model {
  const model = buildModel(id, { supported_endpoints: ['/chat/completions'], ...overrides })
  modelCache.cacheModels(buildModelsResponse(model))
  return model
}

export function cacheNativeResponsesModel(id = 'native', endpoints: Array<string> = ['/responses']): Model {
  const model = buildModel(id, { supported_endpoints: endpoints })
  modelCache.cacheModels(buildModelsResponse(model))
  return model
}

export function textChatResponse(model: string, content: string, id = 'chat_text'): CapiChatCompletionResponse {
  return {
    id,
    object: 'chat.completion',
    created: 100,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop', logprobs: null }],
    usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
  }
}

export function toolChatResponse(
  model: string,
  toolCalls: Array<{ id: string, name: string, arguments: string }>,
  id = 'chat_tools',
): CapiChatCompletionResponse {
  return {
    id,
    object: 'chat.completion',
    created: 100,
    model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: toolCalls.map(c => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments } })),
      },
      finish_reason: 'tool_calls',
      logprobs: null,
    }],
    usage: { prompt_tokens: 17, completion_tokens: 9, total_tokens: 26 },
  }
}

export function chatStreamChunk(
  model: string,
  delta: Record<string, unknown>,
  finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null = null,
  usage?: CapiChatCompletionChunk['usage'],
): CapiChatCompletionChunk {
  return {
    id: 'chat_stream',
    object: 'chat.completion.chunk',
    created: 100,
    model,
    choices: [{ index: 0, delta: delta as CapiChatCompletionChunk['choices'][number]['delta'], finish_reason: finishReason, logprobs: null }],
    ...(usage ? { usage } : {}),
  }
}

export function postBridge(
  body: Record<string, unknown>,
  path = '/v1/responses',
  app = createServer(),
  signal?: AbortSignal,
): Promise<Response> {
  const requestBody = getCachedConfig().responsesOfficialEmulator ? body : { store: false, ...body }
  return app.handle(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody),
    signal,
  }))
}

export function decodeBridgeSse(body: string): Array<{ event?: string, payload?: ResponseStreamEvent }> {
  return parseSse(body).map((event) => {
    if (!event.data || event.data === '[DONE]')
      return { event: event.event }
    return { event: event.event, payload: JSON.parse(event.data) as ResponseStreamEvent }
  })
}

export function bridgeTerminalEvents(events: Array<{ payload?: ResponseStreamEvent }>): Array<ResponseStreamEvent> {
  return events
    .map(e => e.payload)
    .filter((p): p is ResponseStreamEvent => Boolean(p))
    .filter(p => p.type === 'response.completed' || p.type === 'response.incomplete' || p.type === 'response.failed')
}
