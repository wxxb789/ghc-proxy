import type {
  AnthropicContentBlockDeltaEvent,
  AnthropicContentBlockStartEvent,
  AnthropicContentBlockStopEvent,
  AnthropicStreamEventData,
} from '~/translator/anthropic/types'
import type { ResponseStreamEvent } from '~/types'
import { describe, expect, test } from 'bun:test'

import { ResponsesStreamTranslator } from '~/translator/responses/responses-stream-translator'
import { SignatureCodec } from '~/translator/responses/signature-codec'

import { buildResponsesResult } from './helpers'

function createdEvent(): ResponseStreamEvent {
  return {
    type: 'response.created',
    sequence_number: 0,
    response: buildResponsesResult({ id: 'resp_stream_1' }),
  }
}

function summaryDelta(outputIndex: number, summaryIndex: number, delta: string): ResponseStreamEvent {
  return {
    type: 'response.reasoning_summary_text.delta',
    sequence_number: 1,
    output_index: outputIndex,
    item_id: 'rs_1',
    summary_index: summaryIndex,
    delta,
  }
}

function summaryDone(outputIndex: number, summaryIndex: number, text: string): ResponseStreamEvent {
  return {
    type: 'response.reasoning_summary_text.done',
    sequence_number: 2,
    output_index: outputIndex,
    item_id: 'rs_1',
    summary_index: summaryIndex,
    text,
  }
}

function reasoningDone(outputIndex: number): ResponseStreamEvent {
  return {
    type: 'response.output_item.done',
    sequence_number: 3,
    output_index: outputIndex,
    item: {
      id: 'rs_1',
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'Step 1' }, { type: 'summary_text', text: 'Step 2' }],
      encrypted_content: 'enc_abc',
    },
  }
}

function isDeltaOfType(
  event: AnthropicStreamEventData,
  type: 'thinking_delta' | 'signature_delta',
): event is AnthropicContentBlockDeltaEvent {
  return event.type === 'content_block_delta' && event.delta.type === type
}

describe('reasoning summary and signature pairing', () => {
  test('multiple summary parts stream into the thinking block that receives the signature', () => {
    const translator = new ResponsesStreamTranslator()
    translator.onEvent(createdEvent())

    const events: Array<AnthropicStreamEventData> = [
      ...translator.onEvent(summaryDelta(0, 0, 'Step 1')),
      ...translator.onEvent(summaryDone(0, 0, 'Step 1')),
      ...translator.onEvent(summaryDelta(0, 1, 'Step 2')),
      ...translator.onEvent(summaryDone(0, 1, 'Step 2')),
      ...translator.onEvent(reasoningDone(0)),
    ]

    const blockStarts = events.filter(
      (event): event is AnthropicContentBlockStartEvent => event.type === 'content_block_start',
    )
    expect(blockStarts).toHaveLength(1)
    expect(blockStarts[0]?.content_block.type).toBe('thinking')

    const blockStops = events.filter(
      (event): event is AnthropicContentBlockStopEvent => event.type === 'content_block_stop',
    )
    expect(blockStops).toHaveLength(1)
    expect(blockStops[0]?.index).toBe(blockStarts[0]?.index)

    const thinkingDeltas = events.filter(event => isDeltaOfType(event, 'thinking_delta'))
    expect(thinkingDeltas.map(event => event.delta.type === 'thinking_delta' ? event.delta.thinking : '')).toEqual([
      'Step 1',
      'Step 2',
    ])
    for (const event of thinkingDeltas)
      expect(event.index).toBe(blockStarts[0]?.index)

    const signatureDelta = events.find(event => isDeltaOfType(event, 'signature_delta'))
    expect(signatureDelta).toBeDefined()
    expect(signatureDelta?.index).toBe(blockStarts[0]?.index)

    const signature = signatureDelta?.delta.type === 'signature_delta' ? signatureDelta.delta.signature : ''
    expect(SignatureCodec.decodeReasoning(signature)).toEqual({
      encryptedContent: 'enc_abc',
      id: 'rs_1',
    })

    // The signature must be attached to the still-open block, before its stop.
    const signatureIndex = events.indexOf(signatureDelta as AnthropicStreamEventData)
    const stopIndex = events.indexOf(blockStops[0] as AnthropicStreamEventData)
    expect(signatureIndex).toBeGreaterThan(0)
    expect(signatureIndex).toBeLessThan(stopIndex)
  })

  test('summary done without a delta still attributes text to the signed block', () => {
    const translator = new ResponsesStreamTranslator()
    translator.onEvent(createdEvent())

    const events: Array<AnthropicStreamEventData> = [
      ...translator.onEvent(summaryDone(0, 0, 'Full summary')),
      ...translator.onEvent(reasoningDone(0)),
    ]

    const blockStarts = events.filter(event => event.type === 'content_block_start')
    expect(blockStarts).toHaveLength(1)

    const thinkingText = events
      .filter(event => isDeltaOfType(event, 'thinking_delta'))
      .map(event => event.delta.type === 'thinking_delta' ? event.delta.thinking : '')
    expect(thinkingText).toEqual(['Full summary'])

    const signatureDelta = events.find(event => isDeltaOfType(event, 'signature_delta'))
    expect(signatureDelta).toBeDefined()
  })

  test('a later summary part that arrives only via summary_text.done is kept', () => {
    const translator = new ResponsesStreamTranslator()
    translator.onEvent(createdEvent())

    const events: Array<AnthropicStreamEventData> = [
      ...translator.onEvent(summaryDelta(0, 0, 'Step 1')),
      ...translator.onEvent(summaryDone(0, 0, 'Step 1')),
      ...translator.onEvent(summaryDone(0, 1, 'Step 2')),
      ...translator.onEvent(reasoningDone(0)),
    ]

    const blockStarts = events.filter(
      (event): event is AnthropicContentBlockStartEvent => event.type === 'content_block_start',
    )
    expect(blockStarts).toHaveLength(1)

    const thinkingText = events
      .filter(event => isDeltaOfType(event, 'thinking_delta'))
      .map(event => event.delta.type === 'thinking_delta' ? event.delta.thinking : '')
    expect(thinkingText).toEqual(['Step 1', 'Step 2'])

    const signatureDelta = events.find(event => isDeltaOfType(event, 'signature_delta'))
    expect(signatureDelta).toBeDefined()
    expect(signatureDelta?.index).toBe(blockStarts[0]?.index)
  })
})
