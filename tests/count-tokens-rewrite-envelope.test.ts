import type { ConfigFile } from '~/lib/config'
import type { HTTPErrorBody } from '~/lib/error'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import { toErrorResponse } from '~/server'
import { modelCache } from '~/state'

import {
  buildModel,
  buildModelsResponse,
  createApp,
  restoreStateSnapshot,
  saveStateSnapshot,
} from './helpers'

const stateSnapshot = saveStateSnapshot()
let originalRewrites: ConfigFile['modelRewrites']

beforeEach(() => {
  modelCache.clearModels()
  originalRewrites = getCachedConfig().modelRewrites
})

afterEach(() => {
  getCachedConfig().modelRewrites = originalRewrites
  restoreStateSnapshot(stateSnapshot)
})

function countTokens(body: Record<string, unknown>) {
  return createApp('messages').handle(new Request('http://localhost/v1/messages/count_tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

describe('POST /v1/messages/count_tokens model rewriting', () => {
  test('accepts a dash-form model ID for a dot-form catalog entry', async () => {
    modelCache.cacheModels(buildModelsResponse(buildModel('claude-sonnet-4.5')))

    const response = await countTokens({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'Hello!' }],
    })

    expect(response.status).toBe(200)
    const payload = await response.json() as { input_tokens: number }
    expect(payload.input_tokens).toBeGreaterThan(0)
  })

  test('applies configured modelRewrites rules', async () => {
    modelCache.cacheModels(buildModelsResponse(buildModel('claude-sonnet-4.5')))
    getCachedConfig().modelRewrites = [{ from: 'team-alias', to: 'claude-sonnet-4.5' }]

    const response = await countTokens({
      model: 'team-alias',
      messages: [{ role: 'user', content: 'Hello!' }],
    })

    expect(response.status).toBe(200)
  })
})

describe('Anthropic error dialect', () => {
  test('count_tokens 400 uses the Anthropic envelope', async () => {
    modelCache.cacheModels(buildModelsResponse(buildModel('gpt-4.1')))

    const response = await countTokens({
      model: 'claude-haiku-4.5',
      messages: [{ role: 'user', content: 'Hello!' }],
    })

    expect(response.status).toBe(400)
    const payload = await response.json() as {
      type?: string
      error: { message: string }
    }
    expect(payload.type).toBe('error')
    expect(payload.error.message).toContain('could not be resolved')
  })

  test('a JSON parse error on /v1/messages uses the Anthropic envelope', async () => {
    const response = await createApp('messages').handle(new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not valid json',
    }))

    expect(response.status).toBe(400)
    const payload = await response.json() as {
      type?: string
      error?: { type?: string }
    }
    expect(payload.type).toBe('error')
    expect(payload.error?.type).toBe('invalid_request_error')
  })
})

describe('toErrorResponse envelope guards', () => {
  function messagesRequest() {
    return new Request('http://localhost/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
  }

  test('an already-wrapped HTTPError body is preserved, not wrapped twice', async () => {
    const error = new HTTPError(400, {
      type: 'error',
      error: { message: 'already wrapped', type: 'invalid_request_error' },
    } as unknown as HTTPErrorBody)

    const response = toErrorResponse({ code: 'HTTP', error, request: messagesRequest() })

    expect(response.status).toBe(400)
    const payload = await response.json() as Record<string, unknown>
    expect(Object.keys(payload)).toEqual(['type', 'error'])
    expect(payload).toEqual({
      type: 'error',
      error: { message: 'already wrapped', type: 'invalid_request_error' },
    })
  })

  test('a malformed request URL falls back to the OpenAI envelope', async () => {
    // Only `url` is read; a real `Request` cannot be built with a bad URL.
    const malformedRequest = { url: '::not-a-url::' } as unknown as Request

    const response = toErrorResponse({
      code: 'UNKNOWN',
      error: new Error('boom'),
      request: malformedRequest,
    })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: { message: 'boom', type: 'error' },
    })
  })
})
