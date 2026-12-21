import { describe, expect, test } from 'bun:test'
import consola from 'consola'

import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import {
  parseResponsesInputTokensPayload,
  parseResponsesPayload,
} from '~/slices/responses/schema'
import { REASONING_EFFORT_VALUES } from '~/types'

function baseResponses(overrides: Record<string, unknown> = {}) {
  return {
    model: 'gpt-5',
    input: [{ type: 'message', role: 'user', content: 'hello' }],
    ...overrides,
  }
}

function expectUnsupportedTopK(run: () => unknown) {
  try {
    run()
  }
  catch (error) {
    expect(error).toBeInstanceOf(HTTPError)
    const httpError = error as HTTPError
    expect(httpError.status).toBe(400)
    expect(httpError.body.error.details).toContainEqual({
      path: ['top_k'],
      message: 'top_k is not supported by the OpenAI Responses API',
      code: 'custom',
    })
    return
  }
  throw new Error('Expected top_k validation to fail')
}

describe('Responses payload validation', () => {
  test('rejects the non-standard top_k field on create and input_tokens', () => {
    expectUnsupportedTopK(() => parseResponsesPayload({ model: 'gpt-5', input: 'Hello!', top_k: 40 }))
    expectUnsupportedTopK(() => parseResponsesInputTokensPayload({ model: 'gpt-5', input: 'Hello!', top_k: 40 }))
  })

  test('accepts function call outputs without a call ID', () => {
    const input = [
      { type: 'function_call_output', id: 'fco_codex_app_1', name: 'send_message_to_thread', namespace: 'codex_app', output: 'sent' },
      { type: 'function_call_output', call_id: null, output: [{ type: 'input_text', text: 'complete' }], status: null },
    ]
    expect(parseResponsesPayload({ model: 'gpt-5.6-luna', input }).input).toEqual(input as ReturnType<typeof parseResponsesPayload>['input'])
  })

  test('preserves explicit schema failures in the response and validation log', () => {
    const originalWarn = consola.warn
    const warnings: Array<Array<unknown>> = []
    consola.warn = Object.assign((...args: Array<unknown>) => warnings.push(args), { raw: () => {} }) as unknown as typeof consola.warn
    try {
      expect(() => parseResponsesPayload({
        model: 'gpt-5.6-luna',
        input: [{ type: 'function_call_output', call_id: 17, output: 'result' }],
      })).toThrow('Invalid request payload')
    }
    finally {
      consola.warn = originalWarn
    }

    expect(warnings[0]?.[0]).toBe('Invalid request payload')
    expect(warnings[0]?.[1]).toMatchObject({
      context: 'openai.responses',
      issues: [expect.objectContaining({ path: 'input[0].call_id', code: 'invalid_type', expected: 'string' })],
      rawIssues: [expect.objectContaining({ path: ['input', 0, 'call_id'], code: 'invalid_type', expected: 'string' })],
    })
  })

  test('accepts function tool references declared by tool_choice', () => {
    const payload = parseResponsesPayload(baseResponses({
      tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
      tool_choice: { type: 'function', name: 'read_file' },
    }))
    expect(payload.tool_choice).toEqual({ type: 'function', name: 'read_file' })
  })

  test('matches custom tool choice against custom declarations', () => {
    const request = { model: 'chat-only', input: 'hello', tools: [{ type: 'custom', name: 'write_note' }], tool_choice: { type: 'custom' as const, name: 'write_note' } }
    expect(parseResponsesPayload(request).tool_choice).toEqual(request.tool_choice)
    expect(() => parseResponsesPayload({ ...request, tools: [{ type: 'function', name: 'write_note', parameters: { type: 'object' } }] })).toThrow(HTTPError)
  })

  test.each([
    { label: 'ordinary function', type: 'function' as const, name: 'lookup', shim: false, valid: true },
    { label: 'enabled patch shim', type: 'function' as const, name: 'apply_patch', shim: true, valid: true },
    { label: 'disabled patch shim', type: 'function' as const, name: 'apply_patch', shim: false, valid: false },
    { label: 'custom text tool', type: 'custom' as const, name: 'write_note', shim: false, valid: true },
    { label: 'native custom patch without shim', type: 'custom' as const, name: 'apply_patch', shim: false, valid: true },
    { label: 'function mistaken for custom', type: 'custom' as const, name: 'lookup', shim: true, valid: false },
    { label: 'missing function', type: 'function' as const, name: 'missing', shim: true, valid: false },
    { label: 'missing custom tool', type: 'custom' as const, name: 'missing', shim: true, valid: false },
  ])('preserves named tool membership for $label', ({ type, name, shim, valid }) => {
    const config = getCachedConfig()
    const hadShim = Object.hasOwn(config, 'useFunctionApplyPatch')
    const previousShim = config.useFunctionApplyPatch
    config.useFunctionApplyPatch = shim
    const choice = { type, name }
    const request = {
      model: 'chat-only',
      input: 'hello',
      tools: [
        { type: 'function', name: 'lookup', parameters: { type: 'object' } },
        { type: 'custom', name: 'write_note' },
        { type: 'custom', name: 'apply_patch' },
        { type: 'web_search' },
      ],
      tool_choice: choice,
    }
    try {
      if (valid) {
        expect(parseResponsesPayload(request).tool_choice).toEqual(choice)
      }
      else {
        let failure: unknown
        try {
          parseResponsesPayload(request)
        }
        catch (error) {
          failure = error
        }
        expect(failure).toBeInstanceOf(HTTPError)
        const httpError = failure as HTTPError
        expect(httpError.status).toBe(400)
        expect(httpError.body.error.details).toContainEqual({
          code: 'custom',
          path: ['tool_choice', 'name'],
          message: type === 'custom'
            ? 'tool_choice.name must reference a declared custom tool'
            : 'tool_choice.name must reference a declared function tool',
        })
      }
    }
    finally {
      if (hadShim)
        config.useFunctionApplyPatch = previousShim
      else
        delete config.useFunctionApplyPatch
    }
  })

  test('accepts apply_patch tool_choice when the custom-tool shim is enabled', () => {
    const payload = parseResponsesPayload(baseResponses({
      tools: [{ type: 'custom', name: 'apply_patch' }],
      tool_choice: { type: 'function', name: 'apply_patch' },
    }))
    expect(payload.tool_choice).toEqual({ type: 'function', name: 'apply_patch' })
  })

  test('accepts explicit input_file content items', () => {
    const payload = parseResponsesPayload(baseResponses({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'note.txt', file_data: 'data:text/plain;base64,b2s=' }] }],
    }))
    expect(payload.input).toHaveLength(1)
  })

  test('accepts explicit previous_response_id and truncation fields', () => {
    const text = { format: { type: 'json_schema', name: 'reply_schema', schema: { type: 'object' }, strict: true }, verbosity: 'high' }
    const payload = parseResponsesPayload(baseResponses({ previous_response_id: 'resp_123', truncation: 'auto', max_tool_calls: 4, text }))
    expect(payload).toMatchObject({ previous_response_id: 'resp_123', truncation: 'auto', max_tool_calls: 4, text })
  })

  test('accepts official responses tool_choice variants', () => {
    const allowed = { type: 'allowed_tools' as const, mode: 'required' as const, tools: [{ type: 'function' as const, name: 'get_weather' }] }
    const mcp = { type: 'mcp' as const, server_label: 'deepwiki', name: 'search_docs' }
    expect(parseResponsesPayload(baseResponses({ tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }], tool_choice: allowed })).tool_choice).toEqual(allowed)
    expect(parseResponsesPayload(baseResponses({ tool_choice: mcp })).tool_choice).toEqual(mcp)
  })

  test('accepts prompt objects and rejects prompt strings', () => {
    const prompt = { id: 'pmpt_123', variables: { city: 'San Francisco' } }
    expect(parseResponsesPayload(baseResponses({ prompt })).prompt).toEqual(prompt)
    expect(() => parseResponsesPayload(baseResponses({ prompt: 'pmpt_123' }))).toThrow('Invalid request payload')
  })

  test('accepts official stream, caching, and service tier parameters', () => {
    const payload = parseResponsesPayload(baseResponses({
      background: true,
      stream: true,
      stream_options: { include_obfuscation: true },
      prompt_cache_key: 'cache-key',
      prompt_cache_retention: '24h',
      service_tier: 'priority',
      reasoning: { effort: 'high', generate_summary: 'concise', summary: 'detailed' },
    }))
    expect(payload).toMatchObject({
      background: true,
      stream_options: { include_obfuscation: true },
      prompt_cache_retention: '24h',
      service_tier: 'priority',
      reasoning: { effort: 'high', generate_summary: 'concise', summary: 'detailed' },
    })
  })

  test.each([...REASONING_EFFORT_VALUES])('accepts reasoning.effort "%s"', (effort) => {
    const payload = parseResponsesPayload(baseResponses({ model: 'gpt-5.6-sol', reasoning: { effort } }))
    expect(payload.reasoning?.effort).toBe(effort)
  })

  test.each([
    { name: 'rejects function tool_choice when the tool is not declared', patch: { tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }], tool_choice: { type: 'function', name: 'write_file' } } },
    { name: 'rejects invalid truncation values', patch: { truncation: 'middle' } },
    { name: 'rejects previous_response_id together with conversation', patch: { previous_response_id: 'resp_123', conversation: 'conv_123' } },
    { name: 'input_image requires image_url or file_id', patch: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', detail: 'low' }] }] } },
    { name: 'conversation object form requires a non-empty id', patch: { conversation: {} } },
    { name: 'input_file with file_data requires filename', patch: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', file_data: 'data:text/plain;base64,b2s=' }] }] } },
    { name: 'rejects invalid responses text format and retrieve booleans', patch: { text: { format: { type: 'json_schema', schema: { type: 'object' } } } } },
  ])('$name', ({ patch }) => {
    expect(() => parseResponsesPayload(baseResponses(patch))).toThrow('Invalid request payload')
  })

  test('accepts explicit item_reference and input_tokens payloads', () => {
    const payload = parseResponsesInputTokensPayload({
      conversation: { id: 'conv_123' },
      input: [{ type: 'item_reference', id: 'item_123' }, { type: 'message', role: 'user', content: 'hello' }],
    })
    expect(payload.conversation).toEqual({ id: 'conv_123' })
    expect(payload.input).toHaveLength(2)
  })
})
