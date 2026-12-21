import { describe, expect, test } from 'bun:test'

import { getCachedConfig } from '~/lib/config'
import { HTTPError } from '~/lib/error'
import {
  parseAnthropicCountTokensPayload,
  parseAnthropicMessagesPayload,
} from '~/slices/messages/schema'

function baseAnthropic(overrides: Record<string, unknown> = {}) {
  return {
    model: 'claude-opus-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'Hello!' }],
    ...overrides,
  }
}

describe('Anthropic payload validation', () => {
  test('/v1/messages requires max_tokens', () => {
    expect(() => parseAnthropicMessagesPayload({ model: 'claude-haiku-4.5', messages: [{ role: 'user', content: 'Hello!' }] })).toThrow('Invalid request payload')
  })

  test('/v1/messages/count_tokens allows missing max_tokens', () => {
    const payload = parseAnthropicCountTokensPayload({ model: 'claude-haiku-4.5', messages: [{ role: 'user', content: 'Hello!' }] })
    expect(payload.model).toBe('claude-haiku-4.5')
    expect(payload.messages).toHaveLength(1)
    expect(payload.max_tokens).toBeUndefined()
  })

  test.each([
    { name: 'accepts type-tagged server tools without input_schema', tool: { type: 'web_search_future', name: 'web_search', max_uses: 3 } },
    { name: 'accepts name-less server toolsets', tool: { type: 'browser_toolset_20260801' } },
    { name: 'accepts nullable type on ordinary function tools', tool: { type: null, name: 'lookup', input_schema: { type: 'object', properties: {} } } },
  ])('$name', ({ tool }) => {
    const payload = parseAnthropicMessagesPayload(baseAnthropic({ tools: [tool] }))
    expect(payload.tools as unknown).toEqual([tool])
  })

  test.each([
    { name: 'still requires input_schema for ordinary function tools', patch: { tools: [{ name: 'lookup' }] } },
    { name: 'requires input_schema for typed custom function tools', patch: { tools: [{ type: 'custom', name: 'lookup' }] } },
    { name: 'still rejects unrecognized fields inside output_config.format', patch: { output_config: { format: { type: 'json_schema', schema: { type: 'object' }, unsupported_constraint: true } } } },
    { name: 'tool_choice.tool requires a declared tool name', patch: { tools: [{ name: 'get_weather', input_schema: { type: 'object' } }], tool_choice: { type: 'tool' } } },
    { name: 'tool_choice.tool must reference a declared tool', patch: { tools: [{ name: 'get_weather', input_schema: { type: 'object' } }], tool_choice: { type: 'tool', name: 'missing_tool' } } },
    { name: 'thinking.enabled requires a positive budget_tokens', patch: { thinking: { type: 'enabled', budget_tokens: 0 } } },
    { name: 'user messages cannot contain thinking blocks', patch: { messages: [{ role: 'user', content: [{ type: 'thinking', thinking: 'hidden' }] }] } },
    { name: 'rejects unknown block types inside tool_result content (matches Anthropic)', patch: { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'tool_reference', tool_name: 'Skill' }] }] }] } },
  ])('$name', ({ patch }) => {
    expect(() => parseAnthropicMessagesPayload(baseAnthropic(patch))).toThrow('Invalid request payload')
  })

  test('accepts output_config effort values', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const)
      expect(parseAnthropicMessagesPayload(baseAnthropic({ output_config: { effort } })).output_config?.effort).toBe(effort)
  })

  test('accepts nullable output_config effort values', () => {
    expect(parseAnthropicMessagesPayload(baseAnthropic({ output_config: { effort: null } })).output_config?.effort).toBeNull()
  })

  test('accepts structured output_config format values', () => {
    const schema = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }
    const payload = parseAnthropicMessagesPayload(baseAnthropic({ output_config: { effort: 'max', format: { type: 'json_schema', schema } } }))
    expect(payload.output_config?.format).toEqual({ type: 'json_schema', schema })
  })

  test('forwards unrecognized output_config fields instead of rejecting them', () => {
    const payload = parseAnthropicMessagesPayload(baseAnthropic({ output_config: { effort: 'max', unsupported: true } }))
    expect(payload.output_config?.effort).toBe('max')
    expect((payload.output_config as Record<string, unknown>).unsupported).toBe(true)
  })

  test('accepts mid-conversation system messages', () => {
    const payload = parseAnthropicMessagesPayload(baseAnthropic({
      messages: [
        { role: 'user', content: 'Hello!' },
        { role: 'system', content: [{ type: 'text', text: 'Follow repository conventions.' }] },
        { role: 'user', content: 'Continue.' },
      ],
    }))
    expect(payload.messages[1]).toEqual({ role: 'system', content: [{ type: 'text', text: 'Follow repository conventions.' }] })
  })

  test('accepts Claude Code advisor turns with tool_addition system blocks', () => {
    const payload = parseAnthropicMessagesPayload(baseAnthropic({
      model: 'claude-sonnet-5.5',
      max_tokens: 64,
      tools: [
        { name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
        { type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5.5', defer_loading: true },
      ],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'system',
          content: [
            { type: 'text', text: '# Advisor Tool\n\nYou have access to an `advisor` tool.' },
            { type: 'tool_addition', tool: { type: 'tool_reference', name: 'advisor' }, cache_control: { type: 'ephemeral' } },
          ],
          output_config: { effort: 'medium' },
        },
      ],
    }))
    expect(payload.messages[1]).toMatchObject({
      role: 'system',
      content: [{ type: 'text' }, { type: 'tool_addition', tool: { type: 'tool_reference', name: 'advisor' } }],
      output_config: { effort: 'medium' },
    })
  })

  test('accepts tool_removal system blocks and rejects unknown system block types', () => {
    const payload = parseAnthropicMessagesPayload(baseAnthropic({
      messages: [
        { role: 'user', content: 'Hello!' },
        { role: 'system', content: [{ type: 'tool_removal', tool: { type: 'mcp_toolset_reference', server_name: 'github' } }] },
      ],
    }))
    expect(payload.messages[1]).toMatchObject({ role: 'system' })

    for (const badBlock of [{ type: 'tool_addition' }, { type: 'unknown_block' }]) {
      expect(() => parseAnthropicMessagesPayload(baseAnthropic({
        messages: [{ role: 'user', content: 'Hello!' }, { role: 'system', content: [badBlock] }],
      }))).toThrow('Invalid request payload')
    }
  })

  test('accepts advisor_tool_result blocks in assistant history', () => {
    const payload = parseAnthropicMessagesPayload(baseAnthropic({
      model: 'claude-sonnet-5.5',
      messages: [
        { role: 'user', content: 'Plan the refactor.' },
        {
          role: 'assistant',
          content: [
            { type: 'server_tool_use', id: 'srvtoolu_1', name: 'advisor', input: {} },
            { type: 'advisor_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'advisor_redacted_result', encrypted_content: 'opaque', stop_reason: 'end_turn' } },
            { type: 'text', text: 'Here is the plan.' },
          ],
        },
      ],
    }))
    expect(payload.messages[1]).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'server_tool_use', name: 'advisor' },
        { type: 'advisor_tool_result', tool_use_id: 'srvtoolu_1' },
        { type: 'text' },
      ],
    })
  })

  test.each([
    {
      name: 'accepts extended assistant content blocks',
      message: {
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
      },
    },
    {
      name: 'accepts document and provider tool result blocks in user messages',
      message: {
        role: 'user',
        content: [
          { type: 'document', source: { type: 'file', file_id: 'file_123' } },
          { type: 'document', source: { type: 'video', url: 'https://example.com/a.mp4' } },
          { type: 'server_tool_result', tool_use_id: 'srvtu_1', content: 'result' },
          { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_1', content: 'mcp result', is_error: false },
        ],
      },
    },
    {
      name: 'accepts search_result blocks in user messages and tool results',
      message: {
        role: 'user',
        content: [
          { type: 'search_result', source: 'https://example.com/a', title: 'Example A', content: [{ type: 'text', text: 'Alpha' }] },
          { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Preface' }, { type: 'search_result', source: 'https://example.com/b', title: 'Example B', content: [{ type: 'text', text: 'Bravo' }] }] },
          { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_1', content: [{ type: 'search_result', source: 'https://example.com/c', title: 'Example C', content: [{ type: 'text', text: 'Charlie' }] }] },
        ],
      },
    },
    {
      name: 'accepts document blocks inside tool_result content (Anthropic-compatible set)',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Preface' }, { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'file body' } }] }],
      },
    },
  ])('$name', ({ message }) => {
    expect(parseAnthropicMessagesPayload(baseAnthropic({ max_tokens: 100, messages: [message] })).messages).toHaveLength(1)
  })

  describe('acceptToolReference opt-in', () => {
    const toolRefPayload = (content: Array<unknown>) => baseAnthropic({
      model: 'claude-sonnet-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content }] }],
    })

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
        expect(parseAnthropicMessagesPayload(toolRefPayload([{ type: 'text', text: 'loaded' }, { type: 'tool_reference', tool_name: 'Skill' }])).messages).toHaveLength(1)
      })
    })

    test('still rejects tool_reference when explicitly disabled', () => {
      withAcceptToolReference(false, () => {
        expect(() => parseAnthropicMessagesPayload(toolRefPayload([{ type: 'tool_reference', tool_name: 'Skill' }]))).toThrow('Invalid request payload')
      })
    })

    test('still rejects other unknown block types when enabled', () => {
      withAcceptToolReference(true, () => {
        expect(() => parseAnthropicMessagesPayload(toolRefPayload([{ type: 'zzz' }]))).toThrow('Invalid request payload')
      })
    })
  })

  test('validation details expand nested union errors', () => {
    try {
      parseAnthropicMessagesPayload(baseAnthropic({
        messages: [{
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'search_result', source: 'https://example.com', title: 'Broken', content: [{ type: 'text' }] }],
          }],
        }],
      }))
    }
    catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
      const details = (error as HTTPError).body.error.details ?? []
      expect(details.some(d => Array.isArray(d.path) && d.path.includes('content') && d.message.includes('expected string'))).toBe(true)
      return
    }
    throw new Error('Expected validation to fail')
  })
})
