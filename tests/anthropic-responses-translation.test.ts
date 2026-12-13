import { describe, expect, test } from 'bun:test'

import { TranslationFailure } from '~/translator/anthropic/translation-issue'
import { translateAnthropicToResponsesPayload } from '~/translator/responses/anthropic-to-responses'
import { useRouteTestHarness } from './helpers/route-harness'

useRouteTestHarness()

const basePayload = {
  model: 'gpt-5',
  max_tokens: 256,
  messages: [{ role: 'user' as const, content: 'hello' }],
}

describe('responses translation policy', () => {
  test('preserves Anthropic sampling and output token limits on the Responses path', () => {
    const translated = translateAnthropicToResponsesPayload({ ...basePayload, temperature: 0.4, top_p: 0.8 })
    expect(translated.temperature).toBe(0.4)
    expect(translated.top_p).toBe(0.8)
    expect(translated.max_output_tokens).toBe(256)
    expect(translated.reasoning).toBeUndefined()
  })

  test('forwards top_k on the Responses path', () => {
    expect(translateAnthropicToResponsesPayload({ ...basePayload, top_k: 40 }).top_k).toBe(40)
  })

  test('maps Anthropic structured output_config format to Responses text format', () => {
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
    const translated = translateAnthropicToResponsesPayload({
      ...basePayload,
      output_config: { format: { type: 'json_schema', schema, strict: true } },
    })
    expect(translated.text).toEqual({ format: { type: 'json_schema', name: 'anthropic_output', schema, strict: true } })
  })

  test('rejects Anthropic fields that cannot be preserved on the Responses path', () => {
    expect(() => translateAnthropicToResponsesPayload({ ...basePayload, stop_sequences: ['STOP'] })).toThrow(TranslationFailure)
  })

  test.each([
    { name: 'thinking blocks without a valid signature do not produce reasoning items with empty id', thinkingBlock: { type: 'thinking' as const, thinking: 'Let me think...', signature: 'some_encrypted@' } },
    { name: 'thinking blocks without signature are skipped on the Responses path', thinkingBlock: { type: 'thinking' as const, thinking: 'Some thinking' } },
  ])('$name', ({ thinkingBlock }) => {
    const translated = translateAnthropicToResponsesPayload({
      model: 'gpt-5.4-mini',
      max_tokens: 256,
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: [thinkingBlock, { type: 'text', text: 'Hi there!' }] },
        { role: 'user', content: 'follow up' },
      ],
    })
    const input = translated.input as Array<{ type?: string }>
    expect(input.filter(item => item.type === 'reasoning')).toHaveLength(0)
  })

  test.each([
    {
      name: 'forwards Anthropic tool schemas to the Responses path unmodified',
      toolName: 'Bash',
      inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' }, options: { type: 'object', properties: { cwd: { type: 'string' } } } }, required: ['command'] },
      expectedParams: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' }, options: { type: 'object', properties: { cwd: { type: 'string' } } } }, required: ['command'] },
    },
    {
      name: 'strips JSON Schema format annotations from Anthropic tool schemas on the Responses path',
      toolName: 'WebFetch',
      inputSchema: { type: 'object', properties: { url: { type: 'string', format: 'uri' } }, required: ['url'] },
      expectedParams: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
    {
      name: 'strips upstream-incompatible schema metadata from Anthropic tool schemas on the Responses path',
      toolName: 'WebFetch',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { url: { type: 'string', title: 'URL', description: 'Fetch target', format: 'uri', example: 'https://example.com', examples: ['https://example.com'], default: 'https://example.com' } },
      },
      expectedParams: { type: 'object', properties: { url: { type: 'string', description: 'Fetch target' } } },
    },
  ])('$name', ({ toolName, inputSchema, expectedParams }) => {
    const translated = translateAnthropicToResponsesPayload({ ...basePayload, tools: [{ name: toolName, input_schema: inputSchema }] })
    expect(translated.tools).toEqual([{ type: 'function', name: toolName, parameters: expectedParams }])
  })
})

describe('reasoning effort max', () => {
  test.each([
    { name: 'max is preserved for a model that advertises it', model: 'gpt-5.6-luna', effort: 'max' as const, supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], expected: 'max' },
    { name: 'max is clamped to the highest level a model actually advertises', model: 'gpt-5.4', effort: 'max' as const, supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], expected: 'xhigh' },
    { name: 'max passes through unchanged when the model list is unknown', model: 'gpt-5.4', effort: 'max' as const, supportedEfforts: undefined, expected: 'max' },
    { name: 'xhigh is clamped to max for a model that advertises max but not xhigh', model: 'claude-opus-4.6', effort: 'xhigh' as const, supportedEfforts: ['low', 'medium', 'high', 'max'], expected: 'max' },
  ])('$name', ({ model, effort, supportedEfforts, expected }) => {
    const translated = translateAnthropicToResponsesPayload(
      { ...basePayload, model, output_config: { effort } },
      supportedEfforts ? { supportedEfforts: [...supportedEfforts] } : undefined,
    )
    expect(translated.reasoning?.effort).toBe(expected)
  })

  test.each(['claude-opus-5', 'claude-sonnet-5', 'gpt-5.6-sol'])('max reaches %s without downgrade', (model) => {
    const translated = translateAnthropicToResponsesPayload(
      { ...basePayload, model, output_config: { effort: 'max' } },
      { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    )
    expect(translated.reasoning?.effort).toBe('max')
  })
})

describe('reasoning effort clamping covers every branch', () => {
  test.each([
    {
      name: 'thinking:adaptive clamps its hardcoded medium to an advertised level',
      model: 'claude-opus-4.6',
      thinking: { type: 'adaptive' as const },
      options: { supportedEfforts: ['high', 'xhigh', 'max'] },
      expectedEffort: 'max',
      expectNullSummary: false,
    },
    {
      name: 'thinking:enabled clamps the configured default',
      model: 'claude-opus-4.6',
      thinking: { type: 'enabled' as const, budget_tokens: 32000 },
      options: { reasoningEffortResolver: () => 'xhigh' as const, supportedEfforts: ['low', 'medium', 'high', 'max'] },
      expectedEffort: 'max',
      expectNullSummary: false,
    },
    {
      name: 'thinking:disabled keeps none when the model advertises it',
      model: 'claude-opus-4.6',
      thinking: { type: 'disabled' as const },
      options: { supportedEfforts: ['none', 'low', 'medium', 'high', 'max'] },
      expectedEffort: 'none',
      expectNullSummary: true,
    },
    {
      name: 'thinking:disabled moves to the lowest advertised level for grok-4.5',
      model: 'grok-4.5',
      thinking: { type: 'disabled' as const },
      options: { supportedEfforts: ['low', 'medium', 'high'] },
      expectedEffort: 'low',
      expectNullSummary: true,
    },
    {
      name: 'thinking:disabled keeps none for a model with the same metadata that accepts it',
      model: 'gpt-5.3-codex',
      thinking: { type: 'disabled' as const },
      options: { supportedEfforts: ['low', 'medium', 'high', 'xhigh'] },
      expectedEffort: 'none',
      expectNullSummary: false,
    },
  ])('$name', ({ model, thinking, options, expectedEffort, expectNullSummary }) => {
    const translated = translateAnthropicToResponsesPayload(
      { ...basePayload, model, thinking },
      { ...options, supportedEfforts: [...options.supportedEfforts] },
    )
    expect(translated.reasoning?.effort).toBe(expectedEffort)
    if (expectNullSummary)
      expect(translated.reasoning?.summary).toBeNull()
  })
})
