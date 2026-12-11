import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { getCachedConfig } from '~/lib/config'
import { responsesEmulatorState } from '~/state'

import {
  buildResponsesResult,
  createApp,
  restoreStateSnapshot,
  saveStateSnapshot,
  setupDefaultTestState,
} from './helpers'

const stateSnapshot = saveStateSnapshot()
const originalConfig = structuredClone(getCachedConfig())

function enableEmulator() {
  getCachedConfig().responsesOfficialEmulator = true
}

beforeEach(() => {
  setupDefaultTestState()
  enableEmulator()
  responsesEmulatorState.setResponse(buildResponsesResult({
    id: 'resp_page',
    model: 'gpt-5',
    status: 'completed',
  }))
  responsesEmulatorState.setInputItems('resp_page', [
    { id: 'item_1', type: 'compaction', encrypted_content: 'enc_1' },
    { id: 'item_2', type: 'compaction', encrypted_content: 'enc_2' },
    { id: 'item_3', type: 'compaction', encrypted_content: 'enc_3' },
  ])
})

afterEach(() => {
  restoreStateSnapshot(stateSnapshot)
  const config = getCachedConfig()
  for (const key of Object.keys(config)) {
    delete (config as Record<string, unknown>)[key]
  }
  Object.assign(config, structuredClone(originalConfig))
})

async function listItems(query: string) {
  const response = await createApp().handle(
    new Request(`http://localhost/v1/responses/resp_page/input_items${query}`),
  )
  const payload = await response.json() as {
    data: Array<{ id: string }>
    first_id: string | null
    last_id: string | null
    has_more: boolean
  }
  return { response, payload }
}

describe('emulator input_items pagination cursor', () => {
  test('an unknown after cursor terminates pagination instead of repeating page 1', async () => {
    const { response, payload } = await listItems('?after=missing-cursor&limit=2')

    expect(response.status).toBe(200)
    expect(payload.data).toEqual([])
    expect(payload.has_more).toBe(false)
    expect(payload.first_id).toBeNull()
    expect(payload.last_id).toBeNull()
  })

  test('a known after cursor still returns the remaining page', async () => {
    const { payload } = await listItems('?after=item_1&limit=2')

    expect(payload.data.map(item => item.id)).toEqual(['item_2', 'item_3'])
    expect(payload.has_more).toBe(false)
  })
})
