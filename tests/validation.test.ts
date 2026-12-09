import { describe, expect, test } from 'bun:test'
import consola from 'consola'

import {
  parseAnthropicCountTokensPayload,
  parseAnthropicMessagesPayload,
  parseDecisionsRequest,
  parseEmbeddingRequest,
  parseOpenAIChatPayload,
  parseResponsesInputTokensPayload,
  parseResponsesPayload,
  parseSystemOneRequest,
} from '~/ingest/validation'
import { getCachedConfig } from '~/lib/config'
import { HTTPError, withTranslationErrors } from '~/lib/error'
import { TranslationFailure } from '~/translator/anthropic/translation-issue'
import { REASONING_EFFORT_VALUES } from '~/types'

describe('System One payload validation', () => {
  const valid = { model: 'microsoft-decision-1', state: 'evidence', questions: { check: { type: 'noul' } } }

  test.each([
    { patch: { input: 'not state' }, label: 'unknown envelope field' },
    { patch: { model: '' }, label: 'empty model' },
    { patch: { state: null }, label: 'null state' },
    { patch: { state: true }, label: 'boolean state' },
    { patch: { state: 42 }, label: 'numeric state' },
    { patch: { state: Array.from({ length: 10_000 }).fill(null) }, label: 'too many JSON values' },
    { patch: { state: Array.from({ length: 33 }).reduce<unknown>(value => [value], null) }, label: 'excessive JSON depth' },
    { patch: { questions: [] }, label: 'array of questions' },
    { patch: { questions: {} }, label: 'no questions' },
    { patch: { questions: Object.fromEntries(Array.from({ length: 256 }, (_, index) => [index, { type: 'noul' }])) }, label: 'more than 255 questions' },
    { patch: { questions: { check: { type: 'noul', criteria: { yes: 'wrong field' } } } }, label: 'unknown noul criteria field' },
    { patch: { questions: { check: { type: 'choice', criteria: {} } } }, label: 'empty choice criteria' },
    { patch: { questions: { check: { type: 'choice', criteria: { ['__proto__']: 42 } } } }, label: 'non-string own choice criteria' },
    { patch: { questions: { check: { type: 'score', criteria: [] } } }, label: 'empty score criteria' },
    { patch: { questions: { check: { type: 'score', criteria: ['low', null] } } }, label: 'non-string score criteria' },
    { patch: { questions: { check: { type: 'noul', extra: true } } }, label: 'unknown question field' },
    { patch: { ['__proto__']: true }, label: 'unknown __proto__ envelope field' },
  ])('rejects $label', ({ patch }) => {
    expect(() => parseSystemOneRequest({ ...valid, ...patch })).toThrow(HTTPError)
  })

  test('accepts 255 own question keys', () => {
    const questions = Object.fromEntries(Array.from({ length: 255 }, (_, index) => [index, { type: 'noul' as const }]))
    expect(parseSystemOneRequest({ ...valid, questions }).questions).toEqual(questions)
  })
})

function expectUnsupportedTopK(run: () => unknown, apiName: string) {
  try {
    run()
  }
  catch (error) {
    expect(error).toBeInstanceOf(HTTPError)
    const httpError = error as HTTPError
    expect(httpError.status).toBe(400)
    expect(httpError.body.error.details).toContainEqual({
      path: ['top_k'],
      message: `top_k is not supported by the ${apiName}`,
      code: 'custom',
    })
    return
  }

  throw new Error('Expected top_k validation to fail')
}

describe('OpenAI payload validation', () => {
  test('accepts optional embedding fields', () => {
    const payload = parseEmbeddingRequest({
      model: 'text-embedding-3-small',
      input: 'hello',
      dimensions: 256,
      encoding_format: 'base64',
      user: 'user-123',
    })

    expect(payload).toEqual({
      model: 'text-embedding-3-small',
      input: 'hello',
      dimensions: 256,
      encoding_format: 'base64',
      user: 'user-123',
    })
  })

  test('accepts validated completion options', () => {
    const payload = parseOpenAIChatPayload({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Return JSON' }],
      n: 2,
      response_format: { type: 'json_object' },
      seed: 42,
      reasoning_effort: 'high',
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_file',
            parameters: { type: 'object' },
          },
        },
      ],
      tool_choice: {
        type: 'function',
        function: {
          name: 'read_file',
        },
      },
    })

    expect(payload.n).toBe(2)
    expect(payload.response_format).toEqual({ type: 'json_object' })
    expect(payload.seed).toBe(42)
    expect(payload.reasoning_effort).toBe('high')
  })

  test('rejects the non-standard top_k field', () => {
    expectUnsupportedTopK(() => parseOpenAIChatPayload({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Hello!' }],
      top_k: 40,
    }), 'OpenAI Chat Completions API')
  })

  test('rejects malformed completion option types', () => {
    expect(() =>
      parseOpenAIChatPayload({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
        n: '2',
      }),
    ).toThrow('Invalid request payload')

    expect(() =>
      parseOpenAIChatPayload({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
        seed: '42',
      }),
    ).toThrow('Invalid request payload')
  })

  test('rejects unsupported response_format shapes', () => {
    expect(() =>
      parseOpenAIChatPayload({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
        response_format: { type: 'json_schema' },
      }),
    ).toThrow('Invalid request payload')
  })

  test('normalizes response_format to the supported JSON mode shape', () => {
    const payload = parseOpenAIChatPayload({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Hello!' }],
      response_format: {
        type: 'json_object',
        schema: { type: 'object' },
      },
    })

    expect(payload.response_format).toEqual({ type: 'json_object' })
  })

  test('rejects out-of-range preserved sampling controls', () => {
    expect(() =>
      parseOpenAIChatPayload({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
        frequency_penalty: 3,
      }),
    ).toThrow('Invalid request payload')

    expect(() =>
      parseOpenAIChatPayload({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
        logit_bias: { hello: 5 },
      }),
    ).toThrow('Invalid request payload')

    expect(() =>
      parseOpenAIChatPayload({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
        logit_bias: { 123: 101 },
      }),
    ).toThrow('Invalid request payload')
  })

  test('logit_bias key regex mismatch surfaces inner detail (zod invalid_key recursion)', () => {
    try {
      parseOpenAIChatPayload({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
        logit_bias: { hello: 5 },
      })
    }
    catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
      const details = (error as HTTPError).body.error.details ?? []
      // The inner regex-mismatch detail should reach the wire — not just
      // the outer generic "Invalid key in record" — so clients know
      // which constraint (digits-only) they violated.
      expect(details.some(detail =>
        Array.isArray(detail.path)
        && detail.path.includes('logit_bias')
        && detail.path.includes('hello')
        && /pattern|regex|\d/.test(detail.message),
      )).toBe(true)
      return
    }

    throw new Error('Expected validation to fail')
  })

  test('tool_choice.function must reference a declared tool', () => {
    expect(() =>
      parseOpenAIChatPayload({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello!' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'read_file',
              parameters: { type: 'object' },
            },
          },
        ],
        tool_choice: {
          type: 'function',
          function: {
            name: 'write_file',
          },
        },
      }),
    ).toThrow('Invalid request payload')
  })
})

describe('Anthropic payload validation', () => {
  test('/v1/messages requires max_tokens', () => {
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-haiku-4.5',
        messages: [{ role: 'user', content: 'Hello!' }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('/v1/messages/count_tokens allows missing max_tokens', () => {
    const payload = parseAnthropicCountTokensPayload({
      model: 'claude-haiku-4.5',
      messages: [{ role: 'user', content: 'Hello!' }],
    })

    expect(payload.model).toBe('claude-haiku-4.5')
    expect(payload.messages).toHaveLength(1)
    expect(payload.max_tokens).toBeUndefined()
  })

  test('accepts type-tagged server tools without input_schema', () => {
    const tool = {
      type: 'web_search_future',
      name: 'web_search',
      max_uses: 3,
    }
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-opus-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Search the web.' }],
      tools: [tool],
    })

    expect(payload.tools as unknown).toEqual([tool])
  })

  test('accepts name-less server toolsets', () => {
    const tool = { type: 'browser_toolset_20260801' }
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-opus-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Use the browser.' }],
      tools: [tool],
    })

    expect(payload.tools as unknown).toEqual([tool])
  })

  test('accepts nullable type on ordinary function tools', () => {
    const tool = {
      type: null,
      name: 'lookup',
      input_schema: { type: 'object', properties: {} },
    }
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-opus-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Run the tool.' }],
      tools: [tool],
    })

    expect(payload.tools as unknown).toEqual([tool])
  })

  test('still requires input_schema for ordinary function tools', () => {
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-opus-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Run the tool.' }],
        tools: [{ name: 'lookup' }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('requires input_schema for typed custom function tools', () => {
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-opus-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Run the tool.' }],
        tools: [{ type: 'custom', name: 'lookup' }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('accepts output_config effort values', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const payload = parseAnthropicMessagesPayload({
        model: 'claude-haiku-4.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hello!' }],
        output_config: { effort },
      })

      expect(payload.output_config?.effort).toBe(effort)
    }
  })

  test('accepts nullable output_config effort values', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-haiku-4.5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Hello!' }],
      output_config: { effort: null },
    })

    expect(payload.output_config?.effort).toBeNull()
  })

  test('accepts structured output_config format values', () => {
    const schema = {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    }
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-opus-4-8',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Hello!' }],
      output_config: {
        effort: 'max',
        format: {
          type: 'json_schema',
          schema,
        },
      },
    })

    expect(payload.output_config?.format).toEqual({
      type: 'json_schema',
      schema,
    })
  })

  // Behavior change: `output_config` was the only strict container on this
  // boundary, so every field Anthropic added arrived as a local 400 before the
  // request could reach a model that may well accept it. Unknown keys are now
  // forwarded and left for upstream to judge.
  test('forwards unrecognized output_config fields instead of rejecting them', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-opus-4-8',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Hello!' }],
      output_config: {
        effort: 'max',
        unsupported: true,
      },
    })

    expect(payload.output_config?.effort).toBe('max')
    expect((payload.output_config as Record<string, unknown>).unsupported).toBe(true)
  })

  // `format` keeps its strict contract: it is the one field carrying a promise
  // the caller relies on. Accepting an unrecognized key inside it could let a
  // schema-constrained request come back unconstrained without the caller
  // knowing — see docs/solutions/integration-issues/claude-code-messages-startup-payloads.md.
  test('still rejects unrecognized fields inside output_config.format', () => {
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-opus-4-8',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hello!' }],
        output_config: {
          format: {
            type: 'json_schema',
            schema: { type: 'object' },
            unsupported_constraint: true,
          },
        },
      }),
    ).toThrow('Invalid request payload')
  })
  test('accepts mid-conversation system messages', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-opus-4-8',
      max_tokens: 16,
      messages: [
        { role: 'user', content: 'Hello!' },
        { role: 'system', content: [{ type: 'text', text: 'Follow repository conventions.' }] },
        { role: 'user', content: 'Continue.' },
      ],
    })

    expect(payload.messages[1]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'Follow repository conventions.' }],
    })
  })

  test('accepts Claude Code advisor turns with tool_addition system blocks', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-sonnet-5.5',
      max_tokens: 64,
      tools: [
        {
          name: 'Read',
          description: 'read a file',
          input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        },
        { type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5.5', defer_loading: true },
      ],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'system',
          // Shape captured from Claude Code v2.1.300 with `/advisor` enabled.
          content: [
            { type: 'text', text: '# Advisor Tool\n\nYou have access to an `advisor` tool.' },
            {
              type: 'tool_addition',
              tool: { type: 'tool_reference', name: 'advisor' },
              cache_control: { type: 'ephemeral' },
            },
          ],
          output_config: { effort: 'medium' },
        },
      ],
    })

    expect(payload.messages[1]).toMatchObject({
      role: 'system',
      content: [
        { type: 'text' },
        { type: 'tool_addition', tool: { type: 'tool_reference', name: 'advisor' } },
      ],
      output_config: { effort: 'medium' },
    })
  })

  test('accepts tool_removal system blocks and rejects unknown system block types', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-opus-5.5',
      max_tokens: 16,
      messages: [
        { role: 'user', content: 'Hello!' },
        {
          role: 'system',
          content: [{ type: 'tool_removal', tool: { type: 'mcp_toolset_reference', server_name: 'github' } }],
        },
      ],
    })
    expect(payload.messages[1]).toMatchObject({ role: 'system' })

    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-opus-5.5',
        max_tokens: 16,
        messages: [
          { role: 'user', content: 'Hello!' },
          { role: 'system', content: [{ type: 'tool_addition' }] },
        ],
      }),
    ).toThrow('Invalid request payload')

    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-opus-5.5',
        max_tokens: 16,
        messages: [
          { role: 'user', content: 'Hello!' },
          { role: 'system', content: [{ type: 'unknown_block' }] },
        ],
      }),
    ).toThrow('Invalid request payload')
  })

  test('accepts advisor_tool_result blocks in assistant history', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-sonnet-5.5',
      max_tokens: 16,
      messages: [
        { role: 'user', content: 'Plan the refactor.' },
        {
          role: 'assistant',
          content: [
            { type: 'server_tool_use', id: 'srvtoolu_1', name: 'advisor', input: {} },
            {
              type: 'advisor_tool_result',
              tool_use_id: 'srvtoolu_1',
              content: { type: 'advisor_redacted_result', encrypted_content: 'opaque', stop_reason: 'end_turn' },
            },
            { type: 'text', text: 'Here is the plan.' },
          ],
        },
      ],
    })

    const assistant = payload.messages[1]
    expect(assistant?.role).toBe('assistant')
    const content = assistant?.content
    if (!Array.isArray(content)) {
      throw new TypeError('Expected assistant content to be an array')
    }
    expect(content[0]).toMatchObject({ type: 'server_tool_use', name: 'advisor' })
    expect(content[1]).toMatchObject({ type: 'advisor_tool_result', tool_use_id: 'srvtoolu_1' })
  })

  test('tool_choice.tool requires a declared tool name', () => {
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-haiku-4.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hello!' }],
        tools: [
          {
            name: 'get_weather',
            input_schema: { type: 'object' },
          },
        ],
        tool_choice: { type: 'tool' },
      }),
    ).toThrow('Invalid request payload')
  })

  test('tool_choice.tool must reference a declared tool', () => {
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-haiku-4.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hello!' }],
        tools: [
          {
            name: 'get_weather',
            input_schema: { type: 'object' },
          },
        ],
        tool_choice: { type: 'tool', name: 'missing_tool' },
      }),
    ).toThrow('Invalid request payload')
  })

  test('thinking.enabled requires a positive budget_tokens', () => {
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-haiku-4.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Hello!' }],
        thinking: { type: 'enabled', budget_tokens: 0 },
      }),
    ).toThrow('Invalid request payload')
  })

  test('user messages cannot contain thinking blocks', () => {
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-haiku-4.5',
        max_tokens: 16,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'thinking',
                thinking: 'hidden',
              },
            ],
          },
        ],
      }),
    ).toThrow('Invalid request payload')
  })

  test('accepts extended assistant content blocks', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-sonnet-4.6',
      max_tokens: 100,
      messages: [{
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig_1' },
          { type: 'redacted_thinking', data: 'encrypted' },
          { type: 'server_tool_use', id: 'srvtu_1', name: 'web_search', input: { query: 'cats' } },
          { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'echo', server_name: 'example-mcp', input: { text: 'hi' } },
          { type: 'web_search_tool_result', tool_use_id: 'srvtu_1', content: [{ type: 'web_search_result', title: 'Cats', url: 'https://example.com' }] },
          { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_1', content: [{ type: 'text', text: 'hi' }] },
          { type: 'text', text: 'done' },
        ],
      }],
    })

    expect(payload.messages).toHaveLength(1)
  })

  test('accepts document and provider tool result blocks in user messages', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-sonnet-4.6',
      max_tokens: 100,
      messages: [{
        role: 'user',
        content: [
          { type: 'document', source: { type: 'file', file_id: 'file_123' } },
          // Document sources stay a loose object at ingest: a variant newer than
          // the typed union degrades downstream instead of returning 400.
          { type: 'document', source: { type: 'video', url: 'https://example.com/a.mp4' } },
          { type: 'server_tool_result', tool_use_id: 'srvtu_1', content: 'result' },
          { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_1', content: 'mcp result', is_error: false },
        ],
      }],
    })

    expect(payload.messages).toHaveLength(1)
  })

  test('accepts search_result blocks in user messages and tool results', () => {
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-opus-4.7',
      max_tokens: 100,
      messages: [{
        role: 'user',
        content: [
          {
            type: 'search_result',
            source: 'https://example.com/a',
            title: 'Example A',
            content: [{ type: 'text', text: 'Alpha' }],
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'text', text: 'Preface' },
              {
                type: 'search_result',
                source: 'https://example.com/b',
                title: 'Example B',
                content: [{ type: 'text', text: 'Bravo' }],
              },
            ],
          },
          {
            type: 'mcp_tool_result',
            tool_use_id: 'mcptoolu_1',
            content: [
              {
                type: 'search_result',
                source: 'https://example.com/c',
                title: 'Example C',
                content: [{ type: 'text', text: 'Charlie' }],
              },
            ],
          },
        ],
      }],
    })

    expect(payload.messages).toHaveLength(1)
  })

  test('accepts document blocks inside tool_result content (Anthropic-compatible set)', () => {
    // Regression for issue #45 (jpsamuelson report): Anthropic allows
    // text | image | search_result | document inside tool_result.content.
    // The proxy previously rejected document there with a 400.
    const payload = parseAnthropicMessagesPayload({
      model: 'claude-sonnet-5',
      max_tokens: 64,
      messages: [{
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [
            { type: 'text', text: 'Preface' },
            { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'file body' } },
          ],
        }],
      }],
    })

    expect(payload.messages).toHaveLength(1)
  })

  describe('acceptToolReference opt-in', () => {
    function toolReferencePayload(extra: Array<unknown> = []) {
      return {
        model: 'claude-sonnet-5',
        max_tokens: 64,
        messages: [{
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [...extra, { type: 'tool_reference', tool_name: 'Skill' }],
          }],
        }],
      }
    }

    function withAcceptToolReference(value: boolean | undefined, run: () => void) {
      const config = getCachedConfig()
      const saved = config.acceptToolReference
      config.acceptToolReference = value
      try {
        run()
      }
      finally {
        config.acceptToolReference = saved
      }
    }

    test('accepts tool_reference in tool_result content when enabled', () => {
      withAcceptToolReference(true, () => {
        const payload = parseAnthropicMessagesPayload(toolReferencePayload([{ type: 'text', text: 'loaded' }]))
        expect(payload.messages).toHaveLength(1)
      })
    })

    test('still rejects tool_reference when explicitly disabled', () => {
      withAcceptToolReference(false, () => {
        expect(() => parseAnthropicMessagesPayload(toolReferencePayload())).toThrow('Invalid request payload')
      })
    })

    test('still rejects other unknown block types when enabled', () => {
      withAcceptToolReference(true, () => {
        expect(() =>
          parseAnthropicMessagesPayload({
            model: 'claude-sonnet-5',
            max_tokens: 64,
            messages: [{
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'zzz' }] }],
            }],
          }),
        ).toThrow('Invalid request payload')
      })
    })
  })

  test('rejects unknown block types inside tool_result content (matches Anthropic)', () => {
    // tool_reference is only valid when `acceptToolReference` is enabled; see
    // the opt-in tests above. With the default config this stays a 400.
    expect(() =>
      parseAnthropicMessagesPayload({
        model: 'claude-sonnet-5',
        max_tokens: 64,
        messages: [{
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'tool_reference', tool_name: 'Skill' }],
          }],
        }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('validation details expand nested union errors', () => {
    try {
      parseAnthropicMessagesPayload({
        model: 'claude-opus-4.7',
        max_tokens: 100,
        messages: [{
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{
              type: 'search_result',
              source: 'https://example.com',
              title: 'Broken',
              content: [{ type: 'text' }],
            }],
          }],
        }],
      })
    }
    catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
      const details = (error as HTTPError).body.error.details ?? []
      expect(details.some(detail =>
        Array.isArray(detail.path)
        && detail.path.includes('content')
        && detail.message.includes('expected string'),
      )).toBe(true)
      return
    }

    throw new Error('Expected validation to fail')
  })
})

describe('Responses payload validation', () => {
  test('rejects the non-standard top_k field on create and input_tokens', () => {
    expectUnsupportedTopK(() => parseResponsesPayload({
      model: 'gpt-5',
      input: 'Hello!',
      top_k: 40,
    }), 'OpenAI Responses API')

    expectUnsupportedTopK(() => parseResponsesInputTokensPayload({
      model: 'gpt-5',
      input: 'Hello!',
      top_k: 40,
    }), 'OpenAI Responses API')
  })

  test('accepts function call outputs without a call ID', () => {
    const payload = parseResponsesPayload({
      model: 'gpt-5.6-luna',
      input: [
        {
          type: 'function_call_output',
          id: 'fco_codex_app_1',
          name: 'send_message_to_thread',
          namespace: 'codex_app',
          output: 'sent',
        },
        {
          type: 'function_call_output',
          call_id: null,
          output: [{ type: 'input_text', text: 'complete' }],
          status: null,
        },
      ],
    })

    expect(payload.input).toEqual([
      {
        type: 'function_call_output',
        id: 'fco_codex_app_1',
        name: 'send_message_to_thread',
        namespace: 'codex_app',
        output: 'sent',
      },
      {
        type: 'function_call_output',
        call_id: null,
        output: [{ type: 'input_text', text: 'complete' }],
        status: null,
      },
    ])
  })

  test('preserves explicit schema failures in the response and validation log', () => {
    const originalWarn = consola.warn
    const warnings: Array<Array<unknown>> = []
    consola.warn = Object.assign(
      (...args: Array<unknown>) => warnings.push(args),
      { raw: () => {} },
    ) as unknown as typeof consola.warn

    try {
      expect(() => parseResponsesPayload({
        model: 'gpt-5.6-luna',
        input: [{
          type: 'function_call_output',
          call_id: 17,
          output: 'result',
        }],
      })).toThrow('Invalid request payload')
    }
    finally {
      consola.warn = originalWarn
    }

    const warning = warnings[0]
    expect(warning?.[0]).toBe('Invalid request payload')
    expect(warning?.[1]).toMatchObject({
      context: 'openai.responses',
      issues: [expect.objectContaining({
        path: 'input[0].call_id',
        code: 'invalid_type',
        expected: 'string',
      })],
      rawIssues: [expect.objectContaining({
        path: ['input', 0, 'call_id'],
        code: 'invalid_type',
        expected: 'string',
      })],
    })
  })

  test('accepts function tool references declared by tool_choice', () => {
    const payload = parseResponsesPayload({
      model: 'gpt-5',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      tools: [
        {
          type: 'function',
          name: 'read_file',
          parameters: { type: 'object' },
        },
      ],
      tool_choice: {
        type: 'function',
        name: 'read_file',
      },
    })

    expect(payload.tool_choice).toEqual({
      type: 'function',
      name: 'read_file',
    })
  })

  test('matches custom tool choice against custom declarations', () => {
    const request = {
      model: 'chat-only',
      input: 'hello',
      tools: [{ type: 'custom', name: 'write_note' }],
      tool_choice: { type: 'custom' as const, name: 'write_note' },
    }
    expect(parseResponsesPayload(request).tool_choice).toEqual(request.tool_choice)
    expect(() => parseResponsesPayload({
      ...request,
      tools: [{ type: 'function', name: 'write_note', parameters: { type: 'object' } }],
    })).toThrow(HTTPError)
  })

  const namedToolChoices: Array<{
    label: string
    type: 'function' | 'custom'
    name: string
    shim: boolean
    valid: boolean
  }> = [
    { label: 'ordinary function', type: 'function', name: 'lookup', shim: false, valid: true },
    { label: 'enabled patch shim', type: 'function', name: 'apply_patch', shim: true, valid: true },
    { label: 'disabled patch shim', type: 'function', name: 'apply_patch', shim: false, valid: false },
    { label: 'custom text tool', type: 'custom', name: 'write_note', shim: false, valid: true },
    { label: 'native custom patch without shim', type: 'custom', name: 'apply_patch', shim: false, valid: true },
    { label: 'function mistaken for custom', type: 'custom', name: 'lookup', shim: true, valid: false },
    { label: 'missing function', type: 'function', name: 'missing', shim: true, valid: false },
    { label: 'missing custom tool', type: 'custom', name: 'missing', shim: true, valid: false },
  ]

  test.each(namedToolChoices)('preserves named tool membership for $label', ({ type, name, shim, valid }) => {
    const config = getCachedConfig()
    const hadShimSetting = Object.hasOwn(config, 'useFunctionApplyPatch')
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
        if (!(failure instanceof HTTPError))
          throw new Error('Expected named tool validation to fail')
        expect(failure.status).toBe(400)
        expect(failure.body.error.details).toContainEqual({
          code: 'custom',
          path: ['tool_choice', 'name'],
          message: type === 'custom'
            ? 'tool_choice.name must reference a declared custom tool'
            : 'tool_choice.name must reference a declared function tool',
        })
      }
    }
    finally {
      if (hadShimSetting)
        config.useFunctionApplyPatch = previousShim
      else
        delete config.useFunctionApplyPatch
    }
  })

  test('accepts apply_patch tool_choice when the custom-tool shim is enabled', () => {
    const payload = parseResponsesPayload({
      model: 'gpt-5',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      tools: [
        {
          type: 'custom',
          name: 'apply_patch',
        },
      ],
      tool_choice: {
        type: 'function',
        name: 'apply_patch',
      },
    })

    expect(payload.tool_choice).toEqual({
      type: 'function',
      name: 'apply_patch',
    })
  })

  test('rejects function tool_choice when the tool is not declared', () => {
    expect(() =>
      parseResponsesPayload({
        model: 'gpt-5',
        input: [{ type: 'message', role: 'user', content: 'hello' }],
        tools: [
          {
            type: 'function',
            name: 'read_file',
            parameters: { type: 'object' },
          },
        ],
        tool_choice: {
          type: 'function',
          name: 'write_file',
        },
      }),
    ).toThrow('Invalid request payload')
  })

  test('accepts explicit input_file content items', () => {
    const payload = parseResponsesPayload({
      model: 'gpt-5',
      input: [{
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_file',
            filename: 'note.txt',
            file_data: 'data:text/plain;base64,b2s=',
          },
        ],
      }],
    })

    expect(payload.input).toHaveLength(1)
  })

  test('accepts explicit previous_response_id and truncation fields', () => {
    const payload = parseResponsesPayload({
      model: 'gpt-5',
      previous_response_id: 'resp_123',
      truncation: 'auto',
      max_tool_calls: 4,
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      text: {
        format: {
          type: 'json_schema',
          name: 'reply_schema',
          schema: {
            type: 'object',
          },
          strict: true,
        },
        verbosity: 'high',
      },
    })

    expect(payload.previous_response_id).toBe('resp_123')
    expect(payload.truncation).toBe('auto')
    expect(payload.max_tool_calls).toBe(4)
    expect(payload.text).toEqual({
      format: {
        type: 'json_schema',
        name: 'reply_schema',
        schema: {
          type: 'object',
        },
        strict: true,
      },
      verbosity: 'high',
    })
  })

  test('rejects invalid truncation values', () => {
    expect(() =>
      parseResponsesPayload({
        model: 'gpt-5',
        truncation: 'middle',
        input: [{ type: 'message', role: 'user', content: 'hello' }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('accepts official responses tool_choice variants', () => {
    const allowedToolsPayload = parseResponsesPayload({
      model: 'gpt-5',
      tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }],
      tool_choice: {
        type: 'allowed_tools',
        mode: 'required',
        tools: [{ type: 'function', name: 'get_weather' }],
      },
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    })

    const mcpPayload = parseResponsesPayload({
      model: 'gpt-5',
      tool_choice: {
        type: 'mcp',
        server_label: 'deepwiki',
        name: 'search_docs',
      },
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    })

    expect(allowedToolsPayload.tool_choice).toEqual({
      type: 'allowed_tools',
      mode: 'required',
      tools: [{ type: 'function', name: 'get_weather' }],
    })
    expect(mcpPayload.tool_choice).toEqual({
      type: 'mcp',
      server_label: 'deepwiki',
      name: 'search_docs',
    })
  })

  test('accepts prompt objects and rejects prompt strings', () => {
    const payload = parseResponsesPayload({
      model: 'gpt-5',
      prompt: {
        id: 'pmpt_123',
        variables: {
          city: 'San Francisco',
        },
      },
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    })

    expect(payload.prompt).toEqual({
      id: 'pmpt_123',
      variables: {
        city: 'San Francisco',
      },
    })

    expect(() =>
      parseResponsesPayload({
        model: 'gpt-5',
        prompt: 'pmpt_123',
        input: [{ type: 'message', role: 'user', content: 'hello' }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('accepts official stream, caching, and service tier parameters', () => {
    const payload = parseResponsesPayload({
      model: 'gpt-5',
      background: true,
      stream: true,
      stream_options: {
        include_obfuscation: true,
      },
      prompt_cache_key: 'cache-key',
      prompt_cache_retention: '24h',
      service_tier: 'priority',
      reasoning: {
        effort: 'high',
        generate_summary: 'concise',
        summary: 'detailed',
      },
      input: [{ type: 'message', role: 'user', content: 'hello' }],
    })

    expect(payload.background).toBe(true)
    expect(payload.stream_options).toEqual({ include_obfuscation: true })
    expect(payload.prompt_cache_retention).toBe('24h')
    expect(payload.service_tier).toBe('priority')
    expect(payload.reasoning).toEqual({
      effort: 'high',
      generate_summary: 'concise',
      summary: 'detailed',
    })
  })

  // Regression: the /responses ingress schema hardcoded its own effort enum
  // and was never extended when `max` shipped (PR #63), so gpt-5.6 and the
  // Claude family were rejected at the proxy boundary with a local 400 —
  // before the request ever reached a model that advertises `max`.
  for (const effort of REASONING_EFFORT_VALUES) {
    test(`accepts reasoning.effort "${effort}"`, () => {
      const payload = parseResponsesPayload({
        model: 'gpt-5.6-sol',
        reasoning: { effort },
        input: [{ type: 'message', role: 'user', content: 'hello' }],
      })

      expect(payload.reasoning?.effort).toBe(effort)
    })
  }

  test('rejects previous_response_id together with conversation', () => {
    expect(() =>
      parseResponsesPayload({
        model: 'gpt-5',
        previous_response_id: 'resp_123',
        conversation: 'conv_123',
        input: [{ type: 'message', role: 'user', content: 'hello' }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('input_image requires image_url or file_id', () => {
    expect(() =>
      parseResponsesPayload({
        model: 'gpt-5',
        input: [{
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', detail: 'low' }],
        }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('conversation object form requires a non-empty id', () => {
    expect(() =>
      parseResponsesPayload({
        model: 'gpt-5',
        conversation: {},
        input: [{ type: 'message', role: 'user', content: 'hello' }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('input_file with file_data requires filename', () => {
    expect(() =>
      parseResponsesPayload({
        model: 'gpt-5',
        input: [{
          type: 'message',
          role: 'user',
          content: [{
            type: 'input_file',
            file_data: 'data:text/plain;base64,b2s=',
          }],
        }],
      }),
    ).toThrow('Invalid request payload')
  })

  test('accepts explicit item_reference and input_tokens payloads', () => {
    const payload = parseResponsesInputTokensPayload({
      conversation: { id: 'conv_123' },
      input: [
        { type: 'item_reference', id: 'item_123' },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    })

    expect(payload.conversation).toEqual({ id: 'conv_123' })
    expect(payload.input).toHaveLength(2)
  })

  test('rejects invalid responses text format and retrieve booleans', () => {
    expect(() =>
      parseResponsesPayload({
        model: 'gpt-5',
        input: [{ type: 'message', role: 'user', content: 'hello' }],
        text: {
          format: {
            type: 'json_schema',
            schema: { type: 'object' },
          },
        },
      }),
    ).toThrow('Invalid request payload')
  })
})

// ---------------------------------------------------------------------------
// TranslationFailure -> HTTPError mapping
// ---------------------------------------------------------------------------

describe('Decisions payload validation', () => {
  function decisionsRequest(overrides: Record<string, unknown> = {}) {
    return {
      model: 'microsoft-decision-1',
      input: 'Customer wants a refund.',
      questions: [{ type: 'predicate', instructions: 'Is the customer asking for a refund?' }],
      ...overrides,
    }
  }

  function expectDecisionsInvalid(payload: unknown, messageIncludes?: string) {
    try {
      parseDecisionsRequest(payload)
    }
    catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
      const httpError = error as HTTPError
      expect(httpError.status).toBe(400)
      expect(httpError.body.error.type).toBe('invalid_request_error')
      expect(httpError.body.error.param).toBe('openai.decisions')
      if (messageIncludes) {
        expect(httpError.body.error.details?.some(detail =>
          detail.message.includes(messageIncludes),
        )).toBe(true)
      }
      return
    }

    throw new Error('Expected Decisions payload validation to fail')
  }

  test('accepts a minimal Decisions request', () => {
    const parsed = parseDecisionsRequest(decisionsRequest())

    expect(parsed.model).toBe('microsoft-decision-1')
    expect(parsed.questions).toEqual([
      { type: 'predicate', instructions: 'Is the customer asking for a refund?' },
    ])
  })

  test('accepts empty evidence, names, and instructions', () => {
    const parsed = parseDecisionsRequest(decisionsRequest({
      input: '',
      questions: [{ type: 'predicate', name: '', instructions: '' }],
    }))

    expect(parsed.input).toBe('')
    expect(parsed.questions[0]).toEqual({ type: 'predicate', name: '', instructions: '' })
  })

  test('rejects empty and over-limit question arrays', () => {
    expectDecisionsInvalid(decisionsRequest({ questions: [] }))
    expectDecisionsInvalid(decisionsRequest({
      questions: Array.from({ length: 401 }).fill({
        type: 'predicate',
        instructions: 'Is it?',
      }),
    }))
  })

  test('rejects choice and score cardinality violations', () => {
    expectDecisionsInvalid(decisionsRequest({
      questions: [{
        type: 'choice',
        instructions: 'Pick one.',
        choices: [{ value: 'only' }],
      }],
    }))
    expectDecisionsInvalid(decisionsRequest({
      questions: [{
        type: 'choice',
        instructions: 'Pick one.',
        choices: Array.from({ length: 256 }, (_, index) => ({ value: `choice-${index}` })),
      }],
    }))
    expectDecisionsInvalid(decisionsRequest({
      questions: [{
        type: 'score',
        instructions: 'Rate it.',
        levels: [{ label: 'only' }],
      }],
    }))
    expectDecisionsInvalid(decisionsRequest({
      questions: [{
        type: 'score',
        instructions: 'Rate it.',
        levels: Array.from({ length: 11 }, (_, index) => ({ label: `level-${index}` })),
      }],
    }))
  })

  test('rejects stream, unknown fields, and box questions', () => {
    expectDecisionsInvalid(decisionsRequest({ stream: false }))
    expectDecisionsInvalid(decisionsRequest({
      questions: [{ type: 'predicate', instructions: 'Is it?', extra: true }],
    }))
    expectDecisionsInvalid(decisionsRequest({
      questions: [{ type: 'box', instructions: 'Where is it?' }],
    }))
  })

  test('accepts the public optional fields for the policy layer', () => {
    const parsed = parseDecisionsRequest(decisionsRequest({
      safety_identifier: 'user-1',
      prompt_cache_key: 'cache-key',
      prompt_cache_options: { mode: 'explicit' },
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: 'hello', prompt_cache_breakpoint: { mode: 'explicit' } },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
        ],
      }],
    }))

    expect(parsed.safety_identifier).toBe('user-1')
    expect(parsed.prompt_cache_key).toBe('cache-key')
    expect(parsed.input).toHaveLength(1)
  })

  test('accepts legal JSON evidence and rejects over-limit JSON', () => {
    const parsed = parseDecisionsRequest(decisionsRequest({
      input: [{
        role: 'user',
        content: [{ type: 'input_json', data: { ticket: { id: 1 }, tags: ['a', 'b'] } }],
      }],
    }))
    expect(parsed.input).toHaveLength(1)

    let nested: Record<string, unknown> = { leaf: true }
    for (let index = 0; index < 33; index++)
      nested = { nested }
    expectDecisionsInvalid(decisionsRequest({
      input: [{
        role: 'user',
        content: [{ type: 'input_json', data: nested }],
      }],
    }), 'container levels')
  })

  test('preserves an own __proto__ key in JSON evidence', () => {
    const evidence = JSON.parse('{"__proto__":{"flag":true},"ticket":1}') as Record<string, unknown>
    const parsed = parseDecisionsRequest(decisionsRequest({
      input: [{
        role: 'user',
        content: [{ type: 'input_json', data: evidence }],
      }],
    }))

    const parsedEvidence = JSON.parse(JSON.stringify(parsed.input)) as Array<{
      content: Array<{ data: Record<string, unknown> }>
    }>
    const data = parsedEvidence[0].content[0].data
    expect(Object.hasOwn(data, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(data, '__proto__')?.value).toEqual({ flag: true })
  })

  test('rejects an empty model after payload parsing', () => {
    expectDecisionsInvalid(decisionsRequest({ model: '' }))
  })
})

describe('withTranslationErrors', () => {
  // The kind was dropped on both the wire and the log, so a translation-path
  // 400 was indistinguishable from any other and left no trace at all —
  // onError records the failure but logs no line of its own for a local
  // rejection, so nothing downstream reported it.
  test('carries the TranslationFailure kind into the error body', () => {
    const thrown = (() => {
      try {
        withTranslationErrors(() => {
          throw new TranslationFailure('nope', { status: 400, kind: 'unsupported_service_tier' })
        })
      }
      catch (error) {
        return error
      }
    })()

    expect(thrown).toBeInstanceOf(HTTPError)
    const httpError = thrown as HTTPError
    expect(httpError.status).toBe(400)
    expect(httpError.body.error.type).toBe('translation_error')
    expect(httpError.body.error.code).toBe('unsupported_service_tier')
  })

  test('passes non-TranslationFailure errors through untouched', () => {
    const sentinel = new Error('unrelated')
    expect(() => withTranslationErrors(() => {
      throw sentinel
    })).toThrow(sentinel)
  })
})
