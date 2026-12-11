import type { ChatCompletionsPayload } from '~/types'
import { describe, expect, test } from 'bun:test'

import { getTokenCount } from '~/lib/tokenizer'

import { buildGptModel } from './helpers'

const model = buildGptModel('gpt-5.4')
const BASE64_PAYLOAD = 'A'.repeat(80_000)

function imagePayload(url: string, detail?: 'low' | 'high' | 'auto'): ChatCompletionsPayload {
  return {
    model: 'gpt-5.4',
    messages: [{
      role: 'user',
      content: [{
        type: 'image_url',
        image_url: { url, ...(detail ? { detail } : {}) },
      }],
    }],
  }
}

describe('image token estimation', () => {
  test('base64 payload size does not affect the estimate', async () => {
    const small = await getTokenCount(imagePayload('data:image/png;base64,AAAA'), model)
    const large = await getTokenCount(imagePayload(`data:image/png;base64,${BASE64_PAYLOAD}`), model)

    // The 60 KB screenshot used to be BPE-encoded and reported ~55k tokens.
    expect(large.input).toBe(small.input)
    expect(large.input).toBeLessThan(2_000)
  })

  test('low-detail images use the documented fixed cost', async () => {
    const low = await getTokenCount(imagePayload('data:image/png;base64,AAAA', 'low'), model)
    const high = await getTokenCount(imagePayload('data:image/png;base64,AAAA', 'high'), model)

    expect(low.input).toBeLessThan(high.input)
    expect(low.input).toBeLessThan(150)
  })

  test('mixed text and image content still counts the text', async () => {
    const withText = await getTokenCount({
      model: 'gpt-5.4',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'text', text: 'This screenshot shows a failing test.' },
        ],
      }],
    }, model)
    const imageOnly = await getTokenCount(imagePayload('data:image/png;base64,AAAA'), model)

    expect(withText.input).toBeGreaterThan(imageOnly.input)
  })
})
