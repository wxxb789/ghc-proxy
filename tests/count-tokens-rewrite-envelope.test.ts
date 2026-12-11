import type { ConfigFile } from '~/lib/config'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { getCachedConfig } from '~/lib/config'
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
