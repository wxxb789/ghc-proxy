import type { CapiChatCompletionChunk } from '~/core/capi'
import type {
  AnthropicContentBlockDeltaEvent,
  AnthropicContentBlockStartEvent,
  AnthropicStreamEventData,
} from '~/translator/anthropic/types'
import { describe, expect, test } from 'bun:test'

import { AnthropicStreamTranslator } from '~/translator/anthropic/anthropic-stream-transducer'

function buildChunk(toolCall: {
  index: number
  id?: string
  function?: { name?: string, arguments?: string }
}): CapiChatCompletionChunk {
  return {
    id: 'chatcmpl-buffer',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-5.4',
    choices: [{
      index: 0,
      delta: { tool_calls: [toolCall] },
      logprobs: null,
      finish_reason: null,
    }],
  }
}

function toolStart(events: Array<AnthropicStreamEventData>): AnthropicContentBlockStartEvent | undefined {
  return events.find((event): event is AnthropicContentBlockStartEvent => event.type === 'content_block_start')
}

function partialJson(events: Array<AnthropicStreamEventData>): Array<string> {
  return events
    .filter((event): event is AnthropicContentBlockDeltaEvent => event.type === 'content_block_delta')
    .map(event => event.delta.type === 'input_json_delta' ? event.delta.partial_json : '')
}

describe('AnthropicStreamTranslator tool call argument buffering', () => {
  test('arguments that arrive before id and name are not dropped', () => {
    const translator = new AnthropicStreamTranslator()

    const early = translator.onChunk(buildChunk({ index: 0, function: { arguments: '{"city":' } }))
    expect(toolStart(early)).toBeUndefined()

    const started = translator.onChunk(buildChunk({ index: 0, id: 'call_1', function: { name: 'get_weather' } }))
    const block = toolStart(started)
    expect(block).toBeDefined()
    expect(block?.content_block.type).toBe('tool_use')
    expect(partialJson(started)).toEqual(['{"city":'])

    const rest = translator.onChunk(buildChunk({ index: 0, function: { arguments: '"SF"}' } }))
    expect(partialJson(rest)).toEqual(['"SF"}'])
  })

  test('arguments in the same chunk as id and name stream in order', () => {
    const translator = new AnthropicStreamTranslator()

    translator.onChunk(buildChunk({ index: 0, function: { arguments: '{"a":' } }))

    const started = translator.onChunk(buildChunk({
      index: 0,
      id: 'call_2',
      function: { name: 'fn', arguments: '1}' },
    }))

    expect(partialJson(started)).toEqual(['{"a":', '1}'])
  })

  test('id before name buffers arguments until the block can open', () => {
    const translator = new AnthropicStreamTranslator()

    translator.onChunk(buildChunk({ index: 0, id: 'call_3' }))
    const argsOnly = translator.onChunk(buildChunk({ index: 0, function: { arguments: '{"x":1}' } }))
    expect(toolStart(argsOnly)).toBeUndefined()

    const named = translator.onChunk(buildChunk({ index: 0, function: { name: 'fn' } }))
    expect(partialJson(named)).toEqual(['{"x":1}'])
  })
})
