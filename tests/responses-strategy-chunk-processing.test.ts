import type { SSEOutput } from '~/lib/execution-strategy'
import type { ResponsesPayload, ResponsesResult } from '~/types'
import { describe, expect, test } from 'bun:test'

import { createResponsesPassthroughStrategy } from '~/slices/responses/strategy'
import { createFakeRouteTarget } from './helpers/fake-target'

const payload: ResponsesPayload = {
  model: 'gpt-5.4',
  input: [{ type: 'message', role: 'user', content: 'hello' }],
  stream: true,
}

function createStrategy(options: {
  mapResponse?: (response: ResponsesResult) => ResponsesResult
  onTerminalResponse?: (response: ResponsesResult) => void
  onStreamEndWithoutTerminal?: () => void
} = {}) {
  return createResponsesPassthroughStrategy(createFakeRouteTarget(), payload, {
    vision: false,
    initiator: 'user',
    requestContext: {},
    signal: new AbortController().signal,
    ...options,
  })
}

function dataOf(output: SSEOutput | Array<SSEOutput> | null): string {
  if (output === null) {
    throw new Error('expected an SSE output')
  }
  const first = Array.isArray(output) ? output[0] : output
  if (!first) {
    throw new Error('expected a first SSE output')
  }
  return first.data
}

function parse(data: string): Record<string, unknown> {
  return JSON.parse(data) as Record<string, unknown>
}

function nestedId(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('id' in value)) {
    return undefined
  }
  return value.id
}

describe('responses passthrough chunk processing', () => {
  test('stabilizes item ids across chunks', () => {
    const strategy = createStrategy()

    const first = dataOf(strategy.translateStreamChunk({
      event: 'response.output_item.added',
      data: JSON.stringify({
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'item-a', type: 'message' },
      }),
    }))
    expect(nestedId(parse(first).item)).toBe('item-a')

    const renamed = dataOf(strategy.translateStreamChunk({
      event: 'response.output_item.added',
      data: JSON.stringify({
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'item-b', type: 'message' },
      }),
    }))
    expect(nestedId(parse(renamed).item)).toBe('item-a')

    const delta = dataOf(strategy.translateStreamChunk({
      event: 'response.output_text.delta',
      data: JSON.stringify({
        type: 'response.output_text.delta',
        output_index: 0,
        item_id: 'item-b',
        delta: 'x',
      }),
    }))
    expect(parse(delta).item_id).toBe('item-a')
  })

  test('an untouched chunk keeps its original serialization', () => {
    const strategy = createStrategy()
    const original = '{"type":"response.output_text.delta","output_index":0,"item_id":"item-a","delta":"x" }'

    const output = dataOf(strategy.translateStreamChunk({
      event: 'response.output_text.delta',
      data: original,
    }))

    expect(output).toBe(original)
  })

  test('applies the emulator mapping and reports the mapped terminal response once', () => {
    const terminalResponses: Array<ResponsesResult> = []
    const strategy = createStrategy({
      mapResponse: response => ({ ...response, id: 'resp_client' }),
      onTerminalResponse: response => terminalResponses.push(response),
    })

    const created = dataOf(strategy.translateStreamChunk({
      event: 'response.created',
      data: JSON.stringify({
        type: 'response.created',
        response: { id: 'resp_upstream', model: 'gpt-5.4' },
      }),
    }))
    expect(nestedId(parse(created).response)).toBe('resp_client')

    const completedData = dataOf(strategy.translateStreamChunk({
      event: 'response.completed',
      data: JSON.stringify({
        type: 'response.completed',
        response: { id: 'resp_upstream', model: 'gpt-5.4' },
      }),
    }))

    expect(parse(completedData).type).toBe('response.completed')
    expect(terminalResponses).toHaveLength(1)
    expect(terminalResponses[0]?.id).toBe('resp_client')
  })

  test('non-JSON data passes through without a terminal response', () => {
    const strategy = createStrategy()

    const output = dataOf(strategy.translateStreamChunk({
      event: 'response.output_text.delta',
      data: '[DONE]',
    }))

    expect(output).toBe('[DONE]')
  })

  test('valid non-object JSON passes through unchanged', () => {
    let terminalCalls = 0
    const strategy = createStrategy({
      onTerminalResponse: () => {
        terminalCalls += 1
      },
    })

    for (const data of ['null', '42', '"text"', '[1,2]']) {
      expect(dataOf(strategy.translateStreamChunk({
        event: 'response.output_item.added',
        data,
      }))).toBe(data)
    }

    expect(terminalCalls).toBe(0)
  })

  test('a stream without a terminal response reports the missing terminal event', () => {
    let missing = false
    const strategy = createStrategy({
      onStreamEndWithoutTerminal: () => {
        missing = true
      },
    })

    strategy.translateStreamChunk({ event: 'response.output_text.delta', data: '{"type":"response.output_text.delta"}' })
    strategy.onStreamDone?.()

    expect(missing).toBe(true)
  })
})
