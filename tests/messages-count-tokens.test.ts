import { describe, expect, test } from 'bun:test'

import { buildGptModel } from './helpers'
import { cacheModels, createApp, postJson, useRouteTestHarness } from './helpers/route-harness'

useRouteTestHarness()

function postCountTokens(body: Record<string, unknown>) {
  return postJson(createApp('messages'), '/v1/messages/count_tokens', body)
}

describe('POST /v1/messages/count_tokens', () => {
  test('accepts payload without max_tokens and returns token count', async () => {
    cacheModels(buildGptModel('claude-haiku-4.5'))
    const response = await postCountTokens({
      model: 'claude-haiku-4.5',
      messages: [{ role: 'user', content: 'Hello!' }],
    })

    expect(response.status).toBe(200)
    const json = await response.json() as { input_tokens: number }
    expect(typeof json.input_tokens).toBe('number')
    expect(json.input_tokens).toBeGreaterThan(0)
  })

  test.each([
    {
      name: 'returns 400 on invalid payload instead of fake success',
      cachedModel: 'claude-haiku-4.5',
      body: { model: 'claude-haiku-4.5' },
      expectedMessage: 'Invalid request payload',
    },
    {
      name: 'returns 400 when model cannot be resolved',
      cachedModel: 'gpt-4.1',
      body: { model: 'claude-haiku-4.5', messages: [{ role: 'user', content: 'Hello!' }] },
      expectedMessage: 'The selected model could not be resolved',
    },
  ])('$name', async ({ cachedModel, body, expectedMessage }) => {
    cacheModels(buildGptModel(cachedModel))
    const response = await postCountTokens(body)

    expect(response.status).toBe(400)
    const json = await response.json() as { error: { message: string } }
    expect(json.error.message).toContain(expectedMessage)
  })

  test('GPT model with tools gets higher count than raw tokenizer output', async () => {
    cacheModels(buildGptModel('gpt-5.4-mini'))
    const messages = [{ role: 'user', content: 'Hello world, this is a test message for token counting.' }]

    const noTools = await (await postCountTokens({ model: 'gpt-5.4-mini', messages })).json() as { input_tokens: number }
    const withTools = await (await postCountTokens({
      model: 'gpt-5.4-mini',
      messages,
      tools: [{ name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: {} } }],
    })).json() as { input_tokens: number }

    expect(withTools.input_tokens - noTools.input_tokens).toBeGreaterThanOrEqual(200)
  })

  test('mixed built-in and function tools retain function-tool overhead', async () => {
    cacheModels(buildGptModel('claude-opus-5'))
    const messages = [{ role: 'user', content: 'Use the browser to check the weather.' }]
    const count = async (tools?: Array<Record<string, unknown>>) => {
      const response = await postCountTokens({ model: 'claude-opus-5', messages, ...(tools ? { tools } : {}) })
      expect(response.status).toBe(200)
      return (await response.json() as { input_tokens: number }).input_tokens
    }

    const noTools = await count()
    const builtinOnly = await count([{ type: 'browser_toolset_20260801' }])
    const mixed = await count([
      { type: 'browser_toolset_20260801' },
      { name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: {} } },
    ])

    expect(builtinOnly - noTools).toBe(7_550)
    expect(mixed - builtinOnly).toBeGreaterThanOrEqual(300)
  })

  test.each([
    { type: 'browser_toolset_20260801', minimum: 7_500 },
    { type: 'computer_toolset_20260801', minimum: 4_500 },
  ])('counts $type without translating it to Chat tools', async ({ type, minimum }) => {
    cacheModels(buildGptModel('claude-opus-5'))
    const response = await postCountTokens({
      model: 'claude-opus-5',
      messages: [{ role: 'user', content: 'Use the browser.' }],
      tools: [{ type }],
    })

    expect(response.status).toBe(200)
    const json = await response.json() as { input_tokens: number }
    expect(json.input_tokens).toBeGreaterThanOrEqual(minimum)
  })
})
