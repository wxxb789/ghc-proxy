import type { AnthropicContentBlockDeltaEvent } from '~/translator/anthropic/types'
import type { ResponseStreamEvent } from '~/types'
import { describe, expect, test } from 'bun:test'

import {
  MAX_STRING_WHITESPACE,
  MAX_STRUCTURAL_WHITESPACE,
  updateWhitespaceRunState,
} from '~/translator/responses/function-call-stream-guard'
import { ResponsesStreamTranslator } from '~/translator/responses/responses-stream-translator'

import { buildResponsesResult } from './helpers'

function initialState() {
  return {
    consecutiveWhitespaceCount: 0,
    inString: false,
    escaped: false,
  }
}

function createdEvent(): ResponseStreamEvent {
  return {
    type: 'response.created',
    sequence_number: 0,
    response: buildResponsesResult(),
  }
}

function toolCallStarted(): ResponseStreamEvent {
  return {
    type: 'response.output_item.added',
    sequence_number: 1,
    output_index: 0,
    item: {
      id: 'fc-1',
      type: 'function_call',
      call_id: 'call_1',
      name: 'bash',
      arguments: '',
      status: 'in_progress',
    },
  }
}

function argumentsDelta(delta: string): ResponseStreamEvent {
  return {
    type: 'response.function_call_arguments.delta',
    sequence_number: 2,
    output_index: 0,
    item_id: 'fc-1',
    delta,
  }
}

describe('updateWhitespaceRunState', () => {
  test('deep indentation inside a JSON string is content, not a runaway', () => {
    const state = initialState()

    expect(updateWhitespaceRunState(state, '{"code":"')).toBe(false)
    expect(updateWhitespaceRunState(state, ' '.repeat(25))).toBe(false)
    expect(updateWhitespaceRunState(state, '"}')).toBe(false)
    expect(state.inString).toBe(false)
  })

  test('structural whitespace above the limit still aborts', () => {
    const state = initialState()

    expect(updateWhitespaceRunState(state, '{"a":')).toBe(false)
    expect(updateWhitespaceRunState(state, ' '.repeat(MAX_STRUCTURAL_WHITESPACE))).toBe(false)
    expect(updateWhitespaceRunState(state, ' ')).toBe(true)
  })

  test('an extreme run inside a string aborts', () => {
    const state = initialState()

    expect(updateWhitespaceRunState(state, '{"a":"')).toBe(false)
    expect(updateWhitespaceRunState(state, ' '.repeat(MAX_STRING_WHITESPACE))).toBe(false)
    expect(updateWhitespaceRunState(state, ' ')).toBe(true)
  })

  test('escaped quotes keep the parser inside the string', () => {
    const state = initialState()

    expect(updateWhitespaceRunState(state, String.raw`{"a":"say \"`)).toBe(false)
    expect(updateWhitespaceRunState(state, ' '.repeat(25))).toBe(false)
    expect(updateWhitespaceRunState(state, String.raw`\""}`)).toBe(false)
    expect(state.inString).toBe(false)
  })

  test('a run split across deltas is still counted', () => {
    const state = initialState()

    expect(updateWhitespaceRunState(state, ' '.repeat(15))).toBe(false)
    expect(updateWhitespaceRunState(state, ' '.repeat(MAX_STRUCTURAL_WHITESPACE - 15))).toBe(false)
    expect(updateWhitespaceRunState(state, ' ')).toBe(true)
  })
})

describe('ResponsesStreamTranslator tool arguments containing indented code', () => {
  function collectChunk(translator: ResponsesStreamTranslator, delta: string) {
    return translator.onEvent(argumentsDelta(delta))
  }

  test('25-space indented code inside JSON arguments does not abort the stream', () => {
    const translator = new ResponsesStreamTranslator()
    translator.onEvent(createdEvent())
    translator.onEvent(toolCallStarted())

    const prefixEvents = collectChunk(translator, '{"command":"printf ')
    expect(prefixEvents.some(event => event.type === 'error')).toBe(false)

    const indentedEvents = collectChunk(translator, ' '.repeat(25))
    expect(indentedEvents.some(event => event.type === 'error')).toBe(false)

    const suffixEvents = collectChunk(translator, '"')
    expect(suffixEvents.some(event => event.type === 'error')).toBe(false)
    expect(translator.isCompleted).toBe(false)

    const deltas = indentedEvents.filter(
      (event): event is AnthropicContentBlockDeltaEvent => event.type === 'content_block_delta',
    )
    expect(deltas).toHaveLength(1)
    expect(deltas[0]?.delta.type).toBe('input_json_delta')
  })

  test('runaway structural whitespace still aborts the stream', () => {
    const translator = new ResponsesStreamTranslator()
    translator.onEvent(createdEvent())
    translator.onEvent(toolCallStarted())

    translator.onEvent(argumentsDelta('{"a":'))
    const events = translator.onEvent(argumentsDelta(' '.repeat(MAX_STRUCTURAL_WHITESPACE + 1)))

    expect(events.some(event => event.type === 'error')).toBe(true)
    expect(translator.isCompleted).toBe(true)
  })
})
