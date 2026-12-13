import type { ServerSentEventMessage } from 'fetch-event-stream'
import type { ResponseOutputItem, ResponseStreamEvent } from '~/types'

import { describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import { normalizeFunctionParametersSchemaForCopilot } from '~/translator/responses/function-schema'
import { buildResponsesResult, mockResponses, parseSse } from './helpers'
import { buildModelWithEndpoints, cacheModels, createApp, postJson, useRouteTestHarness } from './helpers/route-harness'

describe('normalizeFunctionParametersSchemaForCopilot', () => {
  test('strips upstream-incompatible metadata at every nesting depth', () => {
    const schema: Record<string, unknown> = {
      type: 'object',
      title: 'nowledge_mem_search arguments',
      properties: {
        query: { type: 'string', format: 'uri', examples: ['https://example.com'] },
        options: {
          type: 'object',
          properties: {
            limit: { type: 'integer', default: 10 },
            tags: { type: 'array', items: { type: 'object', properties: { value: { type: 'string', format: 'uri' } } } },
          },
        },
      },
    }

    expect(normalizeFunctionParametersSchemaForCopilot(schema)).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string' },
        options: {
          type: 'object',
          properties: {
            limit: { type: 'integer' },
            tags: { type: 'array', items: { type: 'object', properties: { value: { type: 'string' } } } },
          },
        },
      },
    })
  })

  test.each([
    {
      name: 'preserves a partial required array rather than promoting optionals',
      schema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' } }, required: ['command'] },
    },
    {
      name: 'does not invent a required array when the caller declared none',
      schema: { type: 'object', properties: { a: { type: 'string' } } },
    },
    {
      name: 'preserves an explicit additionalProperties rather than forcing false',
      schema: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: true },
    },
  ])('$name', ({ schema }) => {
    expect(normalizeFunctionParametersSchemaForCopilot(schema)).toEqual(schema)
  })

  test('leaves a composition root untouched', () => {
    const schema = {
      $ref: '#/$defs/Invoke',
      required: ['params'],
      $defs: { Invoke: { type: 'object', properties: { params: { type: 'string' } } } },
    }
    expect(normalizeFunctionParametersSchemaForCopilot(schema)).toBe(schema)
  })

  test('passes through nullish schemas unchanged', () => {
    expect(normalizeFunctionParametersSchemaForCopilot(undefined)).toBeUndefined()
    expect(normalizeFunctionParametersSchemaForCopilot(null)).toBeNull()
  })
})

interface StreamJsonEvent {
  event: string
  data: Record<string, unknown>
}

const jsonChunk = (event: string, data: unknown): ServerSentEventMessage => ({ event, data: JSON.stringify(data) })

function responseLifecycleChunk(
  type: 'response.created' | 'response.completed' | 'response.incomplete' | 'response.failed',
  sequenceNumber: number,
  overrides: Record<string, unknown> = {},
): ServerSentEventMessage {
  const statusByType = {
    'response.created': 'in_progress',
    'response.completed': 'completed',
    'response.incomplete': 'incomplete',
    'response.failed': 'failed',
  } as const
  return jsonChunk(type, {
    type,
    sequence_number: sequenceNumber,
    response: buildResponsesResult({ status: statusByType[type], ...overrides }),
  } satisfies ResponseStreamEvent)
}

function outputItemChunk(
  type: 'response.output_item.added' | 'response.output_item.done',
  sequenceNumber: number,
  outputIndex: number,
  item: ResponseOutputItem,
): ServerSentEventMessage {
  return jsonChunk(type, { type, sequence_number: sequenceNumber, output_index: outputIndex, item } satisfies ResponseStreamEvent)
}

async function streamResponses(chunks: Array<ServerSentEventMessage>): Promise<Response> {
  cacheModels(buildModelWithEndpoints('gpt-5.4', ['/responses']))
  CopilotClient.prototype.createResponses = mockResponses((async function* () {
    for (const chunk of chunks) yield chunk
  })(), [])
  const response = await postJson(createApp('responses'), '/v1/responses', {
    model: 'gpt-5.4',
    stream: true,
    input: [{ type: 'message', role: 'user', content: 'hello' }],
  })
  expect(response.status).toBe(200)
  return response
}

async function collectResponsesStream(chunks: Array<ServerSentEventMessage>): Promise<Array<StreamJsonEvent>> {
  const response = await streamResponses(chunks)
  return parseSse(await response.text())
    .filter(e => e.event && e.data)
    .map(e => ({ event: e.event!, data: JSON.parse(e.data!) as Record<string, unknown> }))
}

describe('responses stream id normalization', () => {
  useRouteTestHarness()

  test('normalizes item_id-bearing child events independently per output index', async () => {
    const events = await collectResponsesStream([
      responseLifecycleChunk('response.created', 1, { id: 'resp_stable' }),
      outputItemChunk('response.output_item.added', 2, 0, { id: 'msg_item_0', type: 'message', role: 'assistant', status: 'in_progress', content: [] }),
      outputItemChunk('response.output_item.added', 3, 1, { id: 'reasoning_item_1', type: 'reasoning', status: 'in_progress', summary: [] }),
      jsonChunk('response.content_part.added', { type: 'response.content_part.added', sequence_number: 4, output_index: 0, content_index: 0, item_id: 'content_part_upstream', part: { type: 'output_text', text: '' } } satisfies ResponseStreamEvent),
      jsonChunk('response.reasoning_summary_part.added', { type: 'response.reasoning_summary_part.added', sequence_number: 5, output_index: 1, summary_index: 0, item_id: 'reasoning_part_upstream', part: { type: 'summary_text', text: '' } } satisfies ResponseStreamEvent),
      jsonChunk('response.some_future_event', { type: 'response.some_future_event', sequence_number: 6, output_index: 1, item_id: 'future_upstream', metadata: { source: 'test' } }),
      jsonChunk('response.content_part.done', { type: 'response.content_part.done', sequence_number: 7, output_index: 0, content_index: 0, item_id: 'content_done_upstream', part: { type: 'output_text', text: 'done' } } satisfies ResponseStreamEvent),
      responseLifecycleChunk('response.completed', 8, { id: 'resp_completed_upstream' }),
    ])

    expect(events.find(e => e.event === 'response.content_part.added')?.data.item_id).toBe('msg_item_0')
    expect(events.find(e => e.event === 'response.content_part.done')?.data.item_id).toBe('msg_item_0')
    expect(events.find(e => e.event === 'response.reasoning_summary_part.added')?.data.item_id).toBe('reasoning_item_1')
    expect(events.find(e => e.event === 'response.some_future_event')?.data.item_id).toBe('reasoning_item_1')
    expect((events.find(e => e.event === 'response.completed')?.data.response as Record<string, unknown> | undefined)?.id).toBe('resp_stable')
  })

  test('seeds the stable id from output_item.done when added is missing', async () => {
    const events = await collectResponsesStream([
      responseLifecycleChunk('response.created', 1, { id: 'resp_stable' }),
      outputItemChunk('response.output_item.done', 2, 0, { id: 'seed_from_done', type: 'message', role: 'assistant', status: 'completed', content: [] }),
      jsonChunk('response.output_text.delta', { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, content_index: 0, item_id: 'late_upstream_child', delta: 'hello' } satisfies ResponseStreamEvent),
    ])

    expect((events.find(e => e.event === 'response.output_item.done')?.data.item as Record<string, unknown> | undefined)?.id).toBe('seed_from_done')
    expect(events.find(e => e.event === 'response.output_text.delta')?.data.item_id).toBe('seed_from_done')
  })

  test('does not rewrite child item ids before a stable output item id exists', async () => {
    const events = await collectResponsesStream([
      responseLifecycleChunk('response.created', 1, { id: 'resp_stable' }),
      jsonChunk('response.some_future_event', { type: 'response.some_future_event', sequence_number: 2, output_index: 0, item_id: 'upstream_before_seed' }),
      outputItemChunk('response.output_item.added', 3, 0, { id: 'stable_afterwards', type: 'message', role: 'assistant', status: 'in_progress', content: [] }),
    ])
    expect(events.find(e => e.event === 'response.some_future_event')?.data.item_id).toBe('upstream_before_seed')
  })

  test.each([
    { name: 'stabilizes response ids on incomplete lifecycle events', event: 'response.incomplete' as const, overrides: { id: 'resp_incomplete_upstream' } },
    { name: 'stabilizes response ids on failed lifecycle events', event: 'response.failed' as const, overrides: { id: 'resp_failed_upstream', error: { message: 'boom' } } },
  ])('$name', async ({ event, overrides }) => {
    const events = await collectResponsesStream([
      responseLifecycleChunk('response.created', 1, { id: 'resp_stable' }),
      responseLifecycleChunk(event, 2, overrides),
    ])
    expect((events.find(e => e.event === event)?.data.response as Record<string, unknown> | undefined)?.id).toBe('resp_stable')
  })

  test('passes malformed json chunks through unchanged', async () => {
    const response = await streamResponses([
      responseLifecycleChunk('response.created', 1, { id: 'resp_stable' }),
      { event: 'response.output_text.delta', data: '{not-json}' },
    ])
    const body = await response.text()
    expect(body).toContain('event: response.output_text.delta')
    expect(body).toContain('data: {not-json}')
  })
})
