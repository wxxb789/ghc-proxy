import type { ChatCompletionsPayload } from '~/types'

import { describe, expect, test } from 'bun:test'

import { TranslationFailure } from '~/core/translation/issue'
import { OpenAIChatAdapter } from '~/slices/chat-completions/openai-chat-adapter'
import { AnthropicMessagesAdapter } from '~/slices/messages/translators/anthropic-messages-adapter'
import { translateAnthropicToResponsesPayload } from '~/slices/messages/translators/anthropic-to-responses'
import { formatDocumentBlock } from '~/slices/messages/translators/document'

import { anthropicToOpenAIFixtures } from './fixtures/anthropic-to-openai'
import { openAIStreamFixtures } from './fixtures/openai-stream-to-anthropic-stream'
import { openAIToAnthropicFixtures } from './fixtures/openai-to-anthropic'
import { useRouteTestHarness } from './helpers/route-harness'

useRouteTestHarness()

describe('Anthropic to OpenAI fixture matrix', () => {
  for (const fixture of anthropicToOpenAIFixtures) {
    test(fixture.name, () => {
      const translator = new AnthropicMessagesAdapter()
      expect(translator.toCapiPlan(fixture.input).payload).toMatchObject(fixture.expected)
      expect(translator.getLastIssues().map(i => i.kind)).toEqual(fixture.expectedIssues)
    })
  }
})

describe('Anthropic mid-conversation system messages', () => {
  const toolRemovalMessages = [
    { role: 'user' as const, content: 'Hello' },
    {
      role: 'system' as const,
      content: [
        { type: 'text' as const, text: 'Advisor enabled.' },
        { type: 'tool_addition' as const, tool: { type: 'tool_reference', name: 'advisor' } },
        { type: 'tool_removal' as const, tool: { type: 'mcp_toolset_reference', server_name: 'github' } },
      ],
    },
  ]

  const advisorHistory = [
    { role: 'user' as const, content: 'Plan the refactor.' },
    {
      role: 'assistant' as const,
      content: [
        { type: 'server_tool_use' as const, id: 'srvtoolu_1', name: 'advisor', input: {} },
        { type: 'advisor_tool_result' as const, tool_use_id: 'srvtoolu_1', content: { type: 'advisor_result', text: 'Split the parser first.' } },
        { type: 'text' as const, text: 'Done.' },
      ],
    },
  ]

  test('fallback translator preserves system turns', () => {
    const result = new AnthropicMessagesAdapter().toCapiPlan({
      model: 'claude-opus-4.8',
      max_tokens: 100,
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'system', content: [{ type: 'text', text: 'Prefer concise replies.' }] },
        { role: 'user', content: 'Continue' },
      ],
    }).payload
    expect(result.messages[1]).toMatchObject({ role: 'system', content: 'Prefer concise replies.' })
  })

  test('responses translator preserves system turns in input order', () => {
    const result = translateAnthropicToResponsesPayload({
      model: 'gpt-5',
      max_tokens: 100,
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'system', content: 'Prefer concise replies.' },
        { role: 'user', content: 'Continue' },
      ],
    })
    expect(result.input).toEqual([
      { type: 'message', role: 'user', content: 'Hello' },
      { type: 'message', role: 'system', content: 'Prefer concise replies.' },
      { type: 'message', role: 'user', content: 'Continue' },
    ])
  })

  test('fallback translator flattens tool removals and drops tool additions', () => {
    const translator = new AnthropicMessagesAdapter()
    const plan = translator.toCapiPlan({ model: 'claude-opus-4.8', max_tokens: 100, messages: toolRemovalMessages })
    expect(plan.payload.messages[1]).toMatchObject({
      role: 'system',
      content: [{ type: 'text', text: 'Advisor enabled.' }, { type: 'text', text: '[tool removed: github]' }],
    })
    expect(translator.getLastIssues().map(i => i.kind)).toContain('lossy_system_tool_removal_flattened')
  })

  test('responses translator flattens tool removals and drops tool additions', () => {
    const result = translateAnthropicToResponsesPayload({ model: 'gpt-5', max_tokens: 100, messages: toolRemovalMessages })
    expect(result.input).toEqual([
      { type: 'message', role: 'user', content: 'Hello' },
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Advisor enabled.' }, { type: 'input_text', text: '[tool removed: github]' }] },
    ])
  })

  test('drops a system turn that carried only a tool_addition', () => {
    const messages = [
      { role: 'user' as const, content: 'Hello' },
      { role: 'system' as const, content: [{ type: 'tool_addition' as const, tool: { type: 'tool_reference', name: 'advisor' } }] },
      { role: 'user' as const, content: 'Continue' },
    ]
    expect(new AnthropicMessagesAdapter().toCapiPlan({ model: 'claude-opus-4.8', max_tokens: 100, messages }).payload.messages.map(m => m.role)).toEqual(['user', 'user'])
    expect(translateAnthropicToResponsesPayload({ model: 'gpt-5', max_tokens: 100, messages }).input).toEqual([
      { type: 'message', role: 'user', content: 'Hello' },
      { type: 'message', role: 'user', content: 'Continue' },
    ])
  })

  test('fallback translator emits a tool message for an assistant server tool result', () => {
    const result = new AnthropicMessagesAdapter().toCapiPlan({ model: 'gpt-4.1', max_tokens: 100, messages: advisorHistory }).payload
    expect(result.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(result.messages[1]).toMatchObject({ content: 'Done.', tool_calls: [{ id: 'srvtoolu_1', function: { name: 'advisor' } }] })
    expect(result.messages[2]).toMatchObject({ tool_call_id: 'srvtoolu_1' })
    expect(result.messages[2]?.content).toContain('Split the parser first.')
  })

  test('responses translator keeps advisor call and result adjacent in history', () => {
    const result = translateAnthropicToResponsesPayload({ model: 'gpt-5', max_tokens: 100, messages: advisorHistory })
    expect(result.input).toMatchObject([
      { type: 'message', role: 'user' },
      { type: 'function_call', call_id: 'srvtoolu_1', name: 'advisor' },
      { type: 'function_call_output', call_id: 'srvtoolu_1' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
    ])
  })

  test('rejects an inline tool definition on translated paths', () => {
    const payload = {
      model: 'gpt-5',
      max_tokens: 100,
      messages: [
        { role: 'user' as const, content: 'Hello' },
        {
          role: 'system' as const,
          content: [{ type: 'tool_addition' as const, tool: { type: 'tool_reference', name: 'get_weather' }, definition: { name: 'get_weather', input_schema: { type: 'object' } } }],
        },
      ],
    }
    expect(() => new AnthropicMessagesAdapter().toCapiPlan(payload)).toThrow(TranslationFailure)
    expect(() => translateAnthropicToResponsesPayload(payload)).toThrow(TranslationFailure)
    try {
      translateAnthropicToResponsesPayload(payload)
    }
    catch (error) {
      expect(error).toBeInstanceOf(TranslationFailure)
      expect((error as TranslationFailure).kind).toBe('unsupported_tool_addition_definition')
    }
  })
})

describe('Anthropic extended content blocks', () => {
  const searchResultConversation = [
    { role: 'user' as const, content: [{ type: 'search_result' as const, source: 'https://example.com/a', title: 'Example A', content: [{ type: 'text' as const, text: 'Alpha' }] }] },
    { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'toolu_1', name: 'read_search', input: { id: 'a' } }] },
    { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'toolu_1', content: [{ type: 'search_result' as const, source: 'https://example.com/b', title: 'Example B', content: [{ type: 'text' as const, text: 'Bravo' }] }] }] },
  ]
  const toolRefConversation = [
    { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'toolu_1', name: 'ToolSearch', input: { query: 'select:Skill' } }] },
    { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'toolu_1', content: [{ type: 'tool_reference' as const, tool_name: 'Skill' }] }] },
  ]

  test('fallback translator tolerates redacted thinking, server tools, MCP results, and documents', () => {
    const translator = new AnthropicMessagesAdapter()
    const result = translator.toCapiPlan({
      model: 'claude-sonnet-4.6',
      max_tokens: 100,
      messages: [
        { role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'file_123' } }] },
        { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'encrypted' }, { type: 'server_tool_use', id: 'srvtu_1', name: 'web_search', input: { query: 'cats' } }, { type: 'text', text: 'done' }] },
        { role: 'user', content: [{ type: 'mcp_tool_result', tool_use_id: 'srvtu_1', content: 'result' }] },
      ],
    }).payload

    expect(result.messages[0]).toMatchObject({ role: 'user', content: '[document attachment omitted: file]' })
    expect(result.messages[1]).toMatchObject({ role: 'assistant', content: 'done', tool_calls: [{ id: 'srvtu_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"cats"}' } }] })
    expect(result.messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'srvtu_1', content: 'result' })
    expect(translator.getLastIssues().map(i => i.kind)).toContain('lossy_thinking_omitted_from_prompt')
  })

  test('fallback translator flattens search_result blocks', () => {
    const result = new AnthropicMessagesAdapter().toCapiPlan({ model: 'claude-opus-4.7', max_tokens: 100, messages: searchResultConversation }).payload
    expect(result.messages[0]).toMatchObject({ role: 'user', content: '[search result]\nTitle: Example A\nSource: https://example.com/a\nContent:\nAlpha' })
    expect(result.messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'toolu_1', content: '[search result]\nTitle: Example B\nSource: https://example.com/b\nContent:\nBravo' })
  })

  test('responses translator flattens search_result blocks', () => {
    const result = translateAnthropicToResponsesPayload({ model: 'claude-opus-4.7', max_tokens: 100, messages: searchResultConversation })
    expect(result.input).toMatchObject([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[search result]\nTitle: Example A\nSource: https://example.com/a\nContent:\nAlpha' }] },
      { type: 'function_call', call_id: 'toolu_1' },
      { type: 'function_call_output', call_id: 'toolu_1', output: [{ type: 'input_text', text: '[search result]\nTitle: Example B\nSource: https://example.com/b\nContent:\nBravo' }] },
    ])
  })

  test('responses translator preserves file/url/base64 documents in tool_result as input_file', () => {
    const result = translateAnthropicToResponsesPayload({
      model: 'claude-opus-4.7',
      max_tokens: 100,
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.pdf' } }] },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
              { type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } },
              { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'inline body' } },
            ],
          }],
        },
      ],
    })
    expect(result.input).toMatchObject([
      { type: 'function_call', call_id: 'toolu_1' },
      {
        type: 'function_call_output',
        call_id: 'toolu_1',
        output: [
          { type: 'input_file', file_data: 'data:application/pdf;base64,JVBERi0=' },
          { type: 'input_file', file_url: 'https://example.com/a.pdf' },
          { type: 'input_text', text: '[document]\ninline body' },
        ],
      },
    ])
  })

  test('formatDocumentBlock handles every document source variant and degrades unknown ones', () => {
    expect(formatDocumentBlock({ type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } })).toBe('[document: https://example.com/a.pdf]')
    expect(formatDocumentBlock({ type: 'document', source: { type: 'file', file_id: 'file_9' } })).toBe('[document: file_9]')
    expect(formatDocumentBlock({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'x' } })).toBe('[document: application/pdf]')
    expect(formatDocumentBlock({ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'hi' } })).toBe('[document]\nhi')
    expect(formatDocumentBlock({ type: 'document', source: { type: 'content', content: [{ type: 'text', text: 'alpha' }, { type: 'text', text: 'beta' }] } })).toBe('[document]\nalpha\nbeta')
    expect(formatDocumentBlock({ type: 'document', source: { type: 'content', content: 'gamma' } })).toBe('[document]\ngamma')
    // @ts-expect-error unknown document source types are not part of the Messages API
    expect(formatDocumentBlock({ type: 'document', source: { type: 'video', url: 'https://example.com/a.mp4' } })).toBe('[document: https://example.com/a.mp4]')
    // @ts-expect-error base64 document sources carry only application/pdf
    expect(formatDocumentBlock({ type: 'document', source: { type: 'base64', media_type: 'image/png', data: 'x' } })).toBe('[document: image/png]')
  })

  test('fallback translator flattens tool_reference in tool_result to text', () => {
    const translator = new AnthropicMessagesAdapter()
    const plan = translator.toCapiPlan({ model: 'claude-opus-4.7', max_tokens: 100, messages: toolRefConversation })
    expect(plan.payload.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'toolu_1', content: '[tool reference: Skill]' })
    expect(translator.getLastIssues().map(i => i.kind)).toContain('lossy_tool_reference_flattened')
  })

  test('responses translator flattens tool_reference in tool_result to text', () => {
    const result = translateAnthropicToResponsesPayload({ model: 'claude-opus-4.7', max_tokens: 100, messages: toolRefConversation })
    expect(result.input).toMatchObject([
      { type: 'function_call', call_id: 'toolu_1' },
      { type: 'function_call_output', call_id: 'toolu_1', output: [{ type: 'input_text', text: '[tool reference: Skill]' }] },
    ])
  })
})

describe('OpenAI to Anthropic non-stream fixture matrix', () => {
  for (const fixture of openAIToAnthropicFixtures) {
    test(fixture.name, () => {
      const translator = new AnthropicMessagesAdapter()
      if (fixture.expectedError) {
        expect(() => translator.fromCapiResponse(fixture.input)).toThrow(TranslationFailure)
        try {
          translator.fromCapiResponse(fixture.input)
        }
        catch (error) {
          expect(error).toBeInstanceOf(TranslationFailure)
          expect(error as TranslationFailure).toMatchObject(fixture.expectedError)
        }
        return
      }
      expect(translator.fromCapiResponse(fixture.input)).toMatchObject(fixture.expected!)
      expect(translator.getLastIssues().map(i => i.kind)).toEqual(fixture.expectedIssues)
    })
  }
})

describe('OpenAI stream to Anthropic stream fixture matrix', () => {
  for (const fixture of openAIStreamFixtures) {
    test(fixture.name, () => {
      const streamTranslator = new AnthropicMessagesAdapter().createStreamSerializer()
      const events = fixture.chunks.flatMap(chunk => streamTranslator.onChunk(chunk))
      events.push(...streamTranslator.onDone())
      expect(events).toEqual(fixture.expectedEvents)
    })
  }
})

describe('CAPI planning', () => {
  test('Claude anthropic requests add cache checkpoints and stream usage', () => {
    const plan = new AnthropicMessagesAdapter().toCapiPlan({
      model: 'claude-sonnet-4-20250514',
      system: 'You are Claude Code.',
      messages: [{ role: 'assistant', content: 'I can help.' }, { role: 'user', content: 'Do the thing.' }],
      tools: [
        { name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'write_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
      ],
      max_tokens: 512,
      stream: true,
    })

    expect(plan.profileId).toBe('claude')
    expect(plan.requestContext.interactionType).toBe('conversation-agent')
    expect(plan.payload.stream_options).toEqual({ include_usage: true })
    expect(plan.payload.messages[0]?.copilot_cache_control).toEqual({ type: 'ephemeral' })
    expect(plan.payload.messages[1]?.copilot_cache_control).toEqual({ type: 'ephemeral' })
    expect(plan.payload.tools?.[1]?.copilot_cache_control).toEqual({ type: 'ephemeral' })
  })

  test('token counting payload strips transport-only fields', () => {
    const payload = new AnthropicMessagesAdapter().toTokenCountPayload({
      model: 'claude-sonnet-4-20250514',
      system: 'System prompt',
      messages: [{ role: 'user', content: 'Hello' }],
      max_tokens: 64,
      stream: true,
    })
    expect(payload.messages.every(m => !('copilot_cache_control' in m))).toBe(true)
    expect(payload.tools ?? []).toEqual([])
    expect('stream_options' in payload).toBe(false)
  })

  test('planning is deterministic for the same conversation', () => {
    const adapter = new OpenAIChatAdapter()
    const payload: ChatCompletionsPayload = {
      model: 'claude-sonnet-4.5',
      stream: true,
      messages: [{ role: 'developer', content: 'Follow repo conventions.' }, { role: 'user', content: 'Implement feature X.' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
    }
    const first = adapter.toCapiPlan(payload)
    const second = adapter.toCapiPlan(payload)
    expect(JSON.stringify(first.payload)).toBe(JSON.stringify(second.payload))
    expect(first.requestContext.interactionId).not.toBe(second.requestContext.interactionId)
  })

  test('forwards all completion options to CAPI payload', () => {
    const options = { n: 2, frequency_penalty: 0.5, presence_penalty: 0.3, logit_bias: { 123: 1, 456: -1 }, logprobs: true, response_format: { type: 'json_object' as const }, seed: 42 }
    const plan = new OpenAIChatAdapter().toCapiPlan({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Hello' }], ...options })
    expect(plan.payload).toMatchObject(options)
  })

  test('explicit reasoning_effort overrides inferred value', () => {
    const plan = new OpenAIChatAdapter().toCapiPlan({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'Think hard' }], thinking_budget: 4000, reasoning_effort: 'high' })
    expect(plan.payload.reasoning_effort).toBe('high')
  })

  test('omits completion options when not provided or explicitly null', () => {
    const adapter = new OpenAIChatAdapter()
    const omitted = adapter.toCapiPlan({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Hello' }] })
    for (const key of ['n', 'frequency_penalty', 'presence_penalty', 'logit_bias', 'logprobs', 'response_format', 'seed'] as const)
      expect(key in omitted.payload).toBe(false)

    const nulled = adapter.toCapiPlan({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Hello' }], n: null, frequency_penalty: null, response_format: null, seed: null })
    for (const key of ['n', 'frequency_penalty', 'response_format', 'seed'] as const)
      expect(key in nulled.payload).toBe(false)
  })
})

describe('sampling parameters', () => {
  test('top_k survives Anthropic -> CAPI planning', () => {
    const plan = new AnthropicMessagesAdapter().toCapiPlan({ model: 'claude-sonnet-4.5', max_tokens: 256, top_k: 40, messages: [{ role: 'user', content: 'hello' }] })
    expect(plan.payload.top_k).toBe(40)
  })

  test('top_k is omitted when the caller did not send it', () => {
    const plan = new AnthropicMessagesAdapter().toCapiPlan({ model: 'claude-sonnet-4.5', max_tokens: 256, messages: [{ role: 'user', content: 'hello' }] })
    expect('top_k' in plan.payload).toBe(false)
  })

  test('top_k no longer records an unsupported issue', () => {
    const adapter = new AnthropicMessagesAdapter()
    adapter.toCapiPlan({ model: 'claude-sonnet-4.5', max_tokens: 256, top_k: 40, messages: [{ role: 'user', content: 'hello' }] })
    expect(adapter.getLastIssues().map(i => i.kind)).not.toContain('unsupported_top_k')
  })
})

describe('output_config.effort on the chat-completions fallback', () => {
  test.each([
    { name: 'an explicit effort wins over the budget heuristic', patch: { thinking: { type: 'enabled' as const, budget_tokens: 4000 }, output_config: { effort: 'max' as const } }, expected: 'max' },
    { name: 'an explicit effort applies without any thinking config', patch: { output_config: { effort: 'xhigh' as const } }, expected: 'xhigh' },
    { name: 'the budget heuristic still applies when no effort is named', patch: { thinking: { type: 'enabled' as const, budget_tokens: 4000 } }, expected: 'low' },
    { name: 'thinking:disabled sends no effort even when one is named', patch: { thinking: { type: 'disabled' as const }, output_config: { effort: 'max' as const } }, expected: undefined },
  ])('$name', ({ patch, expected }) => {
    const payload = new AnthropicMessagesAdapter().toCapiPlan({
      model: 'claude-opus-5',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'hello' }],
      ...patch,
    }).payload
    expect(payload.reasoning_effort).toBe(expected)
  })
})
