import type { CapturedGetResponseCall } from './helpers'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { CopilotClient } from '~/clients'

import {
  createApp,
  mockGetResponse,
  restoreStateSnapshot,
  saveStateSnapshot,
} from './helpers'

const originalGetResponse = CopilotClient.prototype.getResponse
const stateSnapshot = saveStateSnapshot()

beforeEach(() => {
  restoreStateSnapshot(stateSnapshot)
})

afterEach(() => {
  CopilotClient.prototype.getResponse = originalGetResponse
  restoreStateSnapshot(stateSnapshot)
})

function storedResponse() {
  return {
    id: 'resp_123',
    object: 'response',
    status: 'completed',
    model: 'gpt-5',
    created_at: 1,
    output: [],
    output_text: '',
  }
}

describe('GET /responses/{id} stream query', () => {
  test('rejects stream=true instead of parsing an SSE body as JSON', async () => {
    const calls: Array<CapturedGetResponseCall> = []
    CopilotClient.prototype.getResponse = mockGetResponse(storedResponse(), calls)

    const response = await createApp('responses').handle(
      new Request('http://localhost/v1/responses/resp_123?stream=true'),
    )

    expect(response.status).toBe(400)
    const payload = await response.json() as {
      error: { code?: string, param?: string }
    }
    expect(payload.error.code).toBe('unsupported_streaming_retrieve')
    expect(payload.error.param).toBe('stream')
    expect(calls).toHaveLength(0)
  })

  test('stream=false is still forwarded upstream and returns JSON', async () => {
    const calls: Array<CapturedGetResponseCall> = []
    CopilotClient.prototype.getResponse = mockGetResponse(storedResponse(), calls)

    const response = await createApp('responses').handle(
      new Request('http://localhost/v1/responses/resp_123?stream=false&include=reasoning.encrypted_content'),
    )

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.params).toEqual({
      include: ['reasoning.encrypted_content'],
      stream: false,
    })
  })
})
