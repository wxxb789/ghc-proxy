import type {
  AnthropicContentBlockDeltaEvent,
  AnthropicContentBlockStartEvent,
  AnthropicContentBlockStopEvent,
  AnthropicErrorEvent,
  AnthropicMessageStartEvent,
} from '~/translator/anthropic/types'
import type { ResponsesResult, ResponseStreamEvent } from '~/types'

import { describe, expect, test } from 'bun:test'

import { buildErrorEvent, ResponsesStreamTranslator } from '~/translator/responses/responses-stream-translator'
import { buildResponsesResult } from './helpers'

function buildStreamResult(overrides?: Partial<ResponsesResult>): ResponsesResult {
  return buildResponsesResult({
    id: 'resp-test-123',
    model: 'claude-sonnet-4.5',
    status: 'completed',
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
    parallel_tool_calls: false,
    tool_choice: null,
    ...overrides,
  })
}

function createdEvent(overrides?: Partial<ResponsesResult>): ResponseStreamEvent {
  return {
    type: 'response.created',
    sequence_number: 0,
    response: buildStreamResult(overrides),
  }
}
function textDelta(delta: string, outputIndex = 0, contentIndex = 0): ResponseStreamEvent {
  return {
    type: 'response.output_text.delta',
    sequence_number: 1,
    output_index: outputIndex,
    item_id: 'item-1',
    content_index: contentIndex,
    delta,
  }
}
function textDone(text: string, outputIndex = 0, contentIndex = 0): ResponseStreamEvent {
  return {
    type: 'response.output_text.done',
    sequence_number: 2,
    output_index: outputIndex,
    item_id: 'item-1',
    content_index: contentIndex,
    text,
  }
}
function thinkingDelta(delta: string, outputIndex = 0): ResponseStreamEvent {
  return {
    type: 'response.reasoning_summary_text.delta',
    sequence_number: 1,
    output_index: outputIndex,
    item_id: 'item-1',
    summary_index: 0,
    delta,
  }
}
function thinkingDone(text: string, outputIndex = 0): ResponseStreamEvent {
  return {
    type: 'response.reasoning_summary_text.done',
    sequence_number: 2,
    output_index: outputIndex,
    item_id: 'item-1',
    summary_index: 0,
    text,
  }
}
function completedEvent(overrides?: Partial<ResponsesResult>): ResponseStreamEvent {
  return {
    type: 'response.completed',
    sequence_number: 99,
    response: buildStreamResult(overrides),
  }
}
function fnAdded(callId = 'call_abc', name = 'get_weather', id = 'fc-1'): ResponseStreamEvent {
  return {
    type: 'response.output_item.added',
    sequence_number: 1,
    output_index: 0,
    item: { id, type: 'function_call', call_id: callId, name, arguments: '', status: 'in_progress' },
  }
}
function fnArgsDelta(delta: string, outputIndex = 0, itemId = 'fc-1', seq = 2): ResponseStreamEvent {
  return {
    type: 'response.function_call_arguments.delta',
    sequence_number: seq,
    output_index: outputIndex,
    item_id: itemId,
    delta,
  }
}
function fnArgsDone(args: string, name = 'get_weather', itemId = 'fc-1', seq = 3): ResponseStreamEvent {
  return {
    type: 'response.function_call_arguments.done',
    sequence_number: seq,
    output_index: 0,
    item_id: itemId,
    name,
    arguments: args,
  }
}

function startedTranslator(...events: Array<ResponseStreamEvent>) {
  const translator = new ResponsesStreamTranslator()
  translator.onEvent(createdEvent())
  for (const event of events)
    translator.onEvent(event)
  return translator
}

describe('onEvent — response.created', () => {
  test('emits message_start with id/model/usage', () => {
    const events = new ResponsesStreamTranslator().onEvent(createdEvent())
    expect(events).toHaveLength(1)
    expect((events[0] as AnthropicMessageStartEvent)).toMatchObject({
      type: 'message_start',
      message: { id: 'resp-test-123', model: 'claude-sonnet-4.5', role: 'assistant', content: [], stop_reason: null, stop_sequence: null },
    })
  })

  test.each([
    {
      name: 'cached tokens subtracted from input_tokens, added to cache_read_input_tokens',
      usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, input_tokens_details: { cached_tokens: 30 } },
      expected: { input_tokens: 70, cache_read_input_tokens: 30, output_tokens: 0 },
    },
    {
      name: 'missing usage defaults to zeros',
      usage: undefined,
      expected: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
    },
  ])('$name', ({ usage, expected }) => {
    const events = new ResponsesStreamTranslator().onEvent(createdEvent({ usage }))
    expect((events[0] as AnthropicMessageStartEvent).message.usage).toMatchObject(expected)
  })
})

describe('onEvent — text streaming', () => {
  test('output_text.delta opens text block and emits text_delta', () => {
    const events = startedTranslator().onEvent(textDelta('Hello'))
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({ index: 0, content_block: { type: 'text' } })
    expect(events.find(e => e.type === 'content_block_delta')).toMatchObject({ delta: { type: 'text_delta', text: 'Hello' } })
  })

  test('multiple deltas to same output_index/content_index reuse same block', () => {
    const events = startedTranslator(textDelta('Hello')).onEvent(textDelta(' world'))
    expect(events.filter(e => e.type === 'content_block_start')).toHaveLength(0)
    expect(events.find(e => e.type === 'content_block_delta')).toMatchObject({ delta: { type: 'text_delta', text: ' world' } })
  })

  test('output_text.done after deltas does NOT re-append text', () => {
    const events = startedTranslator(textDelta('Hello world')).onEvent(textDone('Hello world'))
    expect(events.filter(e => e.type === 'content_block_delta')).toHaveLength(0)
    expect(events.filter(e => e.type === 'content_block_stop')).toHaveLength(1)
  })

  test('output_text.done without prior delta DOES append text', () => {
    const events = startedTranslator().onEvent(textDone('Full text'))
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({ content_block: { type: 'text' } })
    expect(events.find(e => e.type === 'content_block_delta')).toMatchObject({ delta: { type: 'text_delta', text: 'Full text' } })
  })

  test('empty delta returns empty array', () => {
    expect(startedTranslator().onEvent(textDelta(''))).toEqual([])
  })
})

describe('onEvent — thinking streaming', () => {
  test('reasoning_summary_text.delta opens thinking block and emits thinking_delta', () => {
    const events = startedTranslator().onEvent(thinkingDelta('Let me think'))
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({ content_block: { type: 'thinking' } })
    expect(events.find(e => e.type === 'content_block_delta')).toMatchObject({ delta: { type: 'thinking_delta', thinking: 'Let me think' } })
  })

  test('reasoning_summary_text.done after deltas skips re-append and keeps the block open', () => {
    const events = startedTranslator(thinkingDelta('thinking content')).onEvent(thinkingDone('thinking content'))
    expect(events.filter(e => e.type === 'content_block_delta')).toHaveLength(0)
    expect(events.filter(e => e.type === 'content_block_stop')).toHaveLength(0)
  })

  test('reasoning_summary_text.done without prior delta appends text', () => {
    const events = startedTranslator().onEvent(thinkingDone('full thinking'))
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({ content_block: { type: 'thinking' } })
    expect(events.find(e => e.type === 'content_block_delta')).toMatchObject({ delta: { type: 'thinking_delta', thinking: 'full thinking' } })
  })
})

describe('onEvent — scalar block switching', () => {
  test.each([
    { name: 'text -> thinking: closes text block, opens thinking block', first: textDelta('some text'), second: thinkingDelta('thinking', 1), expectedType: 'thinking' },
    { name: 'thinking -> text: closes thinking block, opens text block', first: thinkingDelta('thinking'), second: textDelta('response'), expectedType: 'text' },
  ])('$name', ({ first, second, expectedType }) => {
    const events = startedTranslator(first).onEvent(second)
    expect((events.find(e => e.type === 'content_block_stop') as AnthropicContentBlockStopEvent).index).toBe(0)
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({ index: 1, content_block: { type: expectedType } })
  })

  test('each switch increments content block index', () => {
    const events = startedTranslator(textDelta('text1'), thinkingDelta('think1', 1)).onEvent(textDelta('text2', 2))
    expect((events.find(e => e.type === 'content_block_start') as AnthropicContentBlockStartEvent).index).toBe(2)
  })
})

describe('onEvent — function calls', () => {
  test('output_item.added with function_call opens tool block with call_id + name', () => {
    const events = startedTranslator().onEvent(fnAdded())
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({
      content_block: { type: 'tool_use', id: 'call_abc', name: 'get_weather' },
    })
  })

  test('function_call_arguments.delta appends input_json_delta', () => {
    const events = startedTranslator(fnAdded()).onEvent(fnArgsDelta('{"city":"SF"}'))
    expect(events.find(e => e.type === 'content_block_delta')).toMatchObject({
      delta: { type: 'input_json_delta', partial_json: '{"city":"SF"}' },
    })
  })

  test('function_call_arguments.done closes block', () => {
    const events = startedTranslator(fnAdded()).onEvent(fnArgsDone('{"city":"SF"}'))
    expect(events.find(e => e.type === 'content_block_stop')).toBeDefined()
  })

  test('missing call_id defaults to tool_call_{index}', () => {
    const events = startedTranslator().onEvent(fnArgsDelta('{"x":1}', 5, 'fc-1', 1))
    const start = events.find(e => e.type === 'content_block_start') as AnthropicContentBlockStartEvent
    expect((start.content_block as { id: string }).id).toBe(`tool_call_${start.index}`)
  })

  test('missing name defaults to function', () => {
    const events = startedTranslator().onEvent(fnArgsDelta('{"x":1}', 7, 'fc-1', 1))
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({ content_block: { name: 'function' } })
  })
})

describe('onEvent — whitespace validation', () => {
  test('20 consecutive whitespace chars in function args: OK', () => {
    const events = startedTranslator(fnAdded('call_1', 'fn')).onEvent(fnArgsDelta(' '.repeat(20)))
    expect(events.filter(e => e.type === 'error')).toHaveLength(0)
  })

  test('21 consecutive whitespace chars: error event', () => {
    const translator = startedTranslator(fnAdded('call_1', 'fn'))
    const events = translator.onEvent(fnArgsDelta(' '.repeat(21)))
    const errorEvent = events.find(e => e.type === 'error') as AnthropicErrorEvent
    expect(errorEvent).toBeDefined()
    expect(errorEvent.error.type).toBe('api_error')
    expect(errorEvent.error.message).toContain('whitespace')
    expect(events.at(-1)).toBe(errorEvent)
    expect(translator.isCompleted).toBe(true)
  })

  test('non-whitespace resets counter', () => {
    const translator = startedTranslator(fnAdded('call_1', 'fn'), fnArgsDelta(' '.repeat(15), 0, 'fc-1', 2), fnArgsDelta('x', 0, 'fc-1', 3))
    const events = translator.onEvent(fnArgsDelta(' '.repeat(15), 0, 'fc-1', 4))
    expect(events.filter(e => e.type === 'error')).toHaveLength(0)
  })
})

describe('onEvent — compaction/reasoning items', () => {
  test('output_item.done with compaction emits thinking block with Thinking... + signature_delta', () => {
    const events = startedTranslator().onEvent({
      type: 'response.output_item.done',
      sequence_number: 1,
      output_index: 0,
      item: { id: 'compact-1', type: 'compaction', encrypted_content: 'encrypted-data' },
    })
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({ content_block: { type: 'thinking' } })
    expect(events.find(e => e.type === 'content_block_delta' && (e as AnthropicContentBlockDeltaEvent).delta.type === 'thinking_delta'))
      .toMatchObject({ delta: { type: 'thinking_delta', thinking: 'Thinking...' } })
    expect(events.find(e => e.type === 'content_block_delta' && (e as AnthropicContentBlockDeltaEvent).delta.type === 'signature_delta')).toBeDefined()
  })

  test('output_item.done with reasoning emits thinking block with signature_delta', () => {
    const events = startedTranslator().onEvent({
      type: 'response.output_item.done',
      sequence_number: 1,
      output_index: 0,
      item: { id: 'reason-1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'I thought about it' }], encrypted_content: 'enc-data' },
    })
    expect(events.find(e => e.type === 'content_block_start')).toMatchObject({ content_block: { type: 'thinking' } })
    expect(events.find(e => e.type === 'content_block_delta' && (e as AnthropicContentBlockDeltaEvent).delta.type === 'signature_delta')).toBeDefined()
  })

  test('missing encrypted_content on compaction returns empty', () => {
    expect(startedTranslator().onEvent({
      type: 'response.output_item.done',
      sequence_number: 1,
      output_index: 0,
      item: { id: '', type: 'compaction', encrypted_content: '' },
    })).toEqual([])
  })
})

describe('onEvent — completion', () => {
  test('response.completed closes all blocks, emits message_delta + message_stop', () => {
    const translator = startedTranslator(textDelta('Hello'))
    const events = translator.onEvent(completedEvent())
    expect(events.find(e => e.type === 'content_block_stop')).toBeDefined()
    expect(events.find(e => e.type === 'message_delta')).toBeDefined()
    expect(events.find(e => e.type === 'message_stop')).toBeDefined()
    expect(translator.isCompleted).toBe(true)
  })

  test('response.incomplete also handled', () => {
    const translator = startedTranslator()
    const events = translator.onEvent({ type: 'response.incomplete', sequence_number: 99, response: buildStreamResult({ status: 'incomplete' }) })
    expect(events.find(e => e.type === 'message_delta')).toBeDefined()
    expect(events.find(e => e.type === 'message_stop')).toBeDefined()
    expect(translator.isCompleted).toBe(true)
  })

  test.each([
    {
      name: 'response.failed emits error event',
      event: { type: 'response.failed', sequence_number: 99, response: buildStreamResult({ status: 'failed', error: { message: 'Rate limit exceeded' } }) } as ResponseStreamEvent,
      expectedMessage: 'Rate limit exceeded',
    },
    {
      name: 'error event emits error event',
      event: { type: 'error', sequence_number: 99, code: 'server_error', message: 'Something went wrong', param: null } as ResponseStreamEvent,
      expectedMessage: 'Something went wrong',
    },
  ])('$name', ({ event, expectedMessage }) => {
    const translator = startedTranslator()
    const events = translator.onEvent(event)
    expect((events.find(e => e.type === 'error') as AnthropicErrorEvent).error.message).toBe(expectedMessage)
    expect(translator.isCompleted).toBe(true)
  })

  test.each([
    { name: 'duplicate response.completed returns empty (idempotent, no re-emit)', trailing: completedEvent() },
    { name: 'response.incomplete after response.completed returns empty (no second terminal pair)', trailing: { type: 'response.incomplete', sequence_number: 99, response: buildStreamResult({ status: 'incomplete' }) } as ResponseStreamEvent },
  ])('$name', ({ trailing }) => {
    const translator = startedTranslator(completedEvent())
    expect(translator.onEvent(trailing)).toHaveLength(0)
    expect(translator.isCompleted).toBe(true)
  })
})

describe('onDone — stream end without completion', () => {
  test('returns error event if not completed', () => {
    const events = startedTranslator().onDone()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', error: { message: 'Responses stream ended without completion' } })
  })

  test('returns empty if already completed (idempotent)', () => {
    expect(startedTranslator(completedEvent()).onDone()).toEqual([])
  })
})

describe('onError — error handling', () => {
  test.each([
    { name: 'Error instance uses error.message', input: new Error('Connection failed'), expected: 'Connection failed' },
    { name: 'non-Error uses generic fallback message', input: 'string error', expected: 'Responses stream failed' },
    { name: 'undefined error uses generic fallback message', input: undefined, expected: 'Responses stream failed' },
  ])('$name', ({ input, expected }) => {
    const translator = new ResponsesStreamTranslator()
    const events = translator.onError(input)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', error: { message: expected } })
    expect(translator.isCompleted).toBe(true)
  })
})

describe('function_call output_item.done after arguments.done', () => {
  const doneItemEvent: ResponseStreamEvent = {
    type: 'response.output_item.done',
    sequence_number: 4,
    output_index: 0,
    item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}', status: 'completed' },
  }

  test('does not throw when output_item.done arrives after arguments.done has closed the block', () => {
    const translator = startedTranslator(fnAdded('call_1', 'get_weather', 'fc_1'), fnArgsDelta('{"city":"Paris"}', 0, 'call_1', 2), fnArgsDone('{"city":"Paris"}', 'get_weather', 'call_1', 3))
    expect(() => translator.onEvent(doneItemEvent)).not.toThrow()
  })

  test('does not duplicate content_block_stop when output_item.done follows arguments.done', () => {
    const translator = startedTranslator(fnAdded('call_1', 'get_weather', 'fc_1'), fnArgsDone('{"city":"Paris"}', 'get_weather', 'call_1', 2))
    const events = translator.onEvent(doneItemEvent)
    expect(events.filter(e => e.type === 'content_block_stop')).toHaveLength(0)
    expect(events.filter(e => e.type === 'content_block_start')).toHaveLength(0)
  })
})

describe('buildErrorEvent', () => {
  test('builds error event with correct structure', () => {
    expect(buildErrorEvent('test error')).toEqual({ type: 'error', error: { type: 'api_error', message: 'test error' } })
  })
})
