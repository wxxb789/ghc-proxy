import type { ResponseInputItem } from '~/types'
import { describe, expect, test } from 'bun:test'

import { createResponsesEmulatorState } from '~/state/responses-emulator-state'

import { buildResponsesResult } from './helpers'

describe('responses emulator state copy isolation', () => {
  test('input items are isolated from the caller in both directions', () => {
    const state = createResponsesEmulatorState({ maxTotalEntries: 10 })
    const items: Array<ResponseInputItem> = [
      { type: 'message', role: 'user', content: 'original' },
    ]

    state.setInputItems('resp_1', items)
    items[0] = { type: 'message', role: 'user', content: 'caller-mutation' }

    const firstRead = state.getInputItems('resp_1')
    expect(firstRead).toEqual([{ type: 'message', role: 'user', content: 'original' }])

    firstRead![0] = { type: 'message', role: 'user', content: 'read-mutation' }
    expect(state.getInputItems('resp_1')).toEqual([
      { type: 'message', role: 'user', content: 'original' },
    ])
  })

  test('stored responses are isolated from later caller mutation', () => {
    const state = createResponsesEmulatorState({ maxTotalEntries: 10 })
    const response = buildResponsesResult({ id: 'resp_2', model: 'gpt-5' })

    state.setResponse(response)
    response.model = 'mutated-model'

    expect(state.getResponse('resp_2')?.model).toBe('gpt-5')
  })

  test('setters do not return a second deep copy of the stored value', () => {
    const state = createResponsesEmulatorState({ maxTotalEntries: 10 })

    expect(state.setInputItems('resp_3', [])).toBeUndefined()
    expect(state.setResponse(buildResponsesResult({ id: 'resp_3' }))).toBeUndefined()
    state.clear()
  })
})
