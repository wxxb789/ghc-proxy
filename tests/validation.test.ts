import { describe, expect, test } from 'bun:test'

import { TranslationFailure } from '~/core/translation/issue'
import { HTTPError, withTranslationErrors } from '~/lib/error'
import { parseOpenAIChatPayload } from '~/slices/chat-completions/schema'
import { parseDecisionsRequest } from '~/slices/decisions/schema'
import { parseEmbeddingRequest } from '~/slices/embeddings/schema'
import { parseSystemOneRequest } from '~/slices/systemone/schema'

export function expectUnsupportedTopK(run: () => unknown, apiName: string) {
  try {
    run()
  }
  catch (error) {
    expect(error).toBeInstanceOf(HTTPError)
    const httpError = error as HTTPError
    expect(httpError.status).toBe(400)
    expect(httpError.body.error.details).toContainEqual({
      path: ['top_k'],
      message: `top_k is not supported by the ${apiName}`,
      code: 'custom',
    })
    return
  }
  throw new Error('Expected top_k validation to fail')
}

describe('System One payload validation', () => {
  const valid = { model: 'microsoft-decision-1', state: 'evidence', questions: { check: { type: 'noul' } } }

  test.each([
    { patch: { input: 'not state' }, label: 'unknown envelope field' },
    { patch: { model: '' }, label: 'empty model' },
    { patch: { state: null }, label: 'null state' },
    { patch: { state: true }, label: 'boolean state' },
    { patch: { state: 42 }, label: 'numeric state' },
    { patch: { state: Array.from({ length: 10_000 }).fill(null) }, label: 'too many JSON values' },
    { patch: { state: Array.from({ length: 33 }).reduce<unknown>(v => [v], null) }, label: 'excessive JSON depth' },
    { patch: { questions: [] }, label: 'array of questions' },
    { patch: { questions: {} }, label: 'no questions' },
    { patch: { questions: Object.fromEntries(Array.from({ length: 256 }, (_, i) => [i, { type: 'noul' }])) }, label: 'more than 255 questions' },
    { patch: { questions: { check: { type: 'noul', criteria: { yes: 'wrong field' } } } }, label: 'unknown noul criteria field' },
    { patch: { questions: { check: { type: 'choice', criteria: {} } } }, label: 'empty choice criteria' },
    { patch: { questions: { check: { type: 'choice', criteria: { ['__proto__']: 42 } } } }, label: 'non-string own choice criteria' },
    { patch: { questions: { check: { type: 'score', criteria: [] } } }, label: 'empty score criteria' },
    { patch: { questions: { check: { type: 'score', criteria: ['low', null] } } }, label: 'non-string score criteria' },
    { patch: { questions: { check: { type: 'noul', extra: true } } }, label: 'unknown question field' },
    { patch: { ['__proto__']: true }, label: 'unknown __proto__ envelope field' },
  ])('rejects $label', ({ patch }) => {
    expect(() => parseSystemOneRequest({ ...valid, ...patch })).toThrow(HTTPError)
  })

  test('accepts 255 own question keys', () => {
    const questions = Object.fromEntries(Array.from({ length: 255 }, (_, i) => [i, { type: 'noul' as const }]))
    expect(parseSystemOneRequest({ ...valid, questions }).questions).toEqual(questions)
  })
})

describe('OpenAI payload validation', () => {
  const baseChat = { model: 'gpt-4o', messages: [{ role: 'user', content: 'Hello!' }] }

  test('accepts optional embedding fields', () => {
    const req = { model: 'text-embedding-3-small', input: 'hello', dimensions: 256, encoding_format: 'base64', user: 'user-123' }
    expect(parseEmbeddingRequest(req)).toEqual(req as ReturnType<typeof parseEmbeddingRequest>)
  })

  test('accepts validated completion options', () => {
    const payload = parseOpenAIChatPayload({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Return JSON' }],
      n: 2,
      response_format: { type: 'json_object' },
      seed: 42,
      reasoning_effort: 'high',
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'read_file' } },
    })
    expect(payload).toMatchObject({ n: 2, response_format: { type: 'json_object' }, seed: 42, reasoning_effort: 'high' })
  })

  test('rejects the non-standard top_k field', () => {
    expectUnsupportedTopK(() => parseOpenAIChatPayload({ ...baseChat, top_k: 40 }), 'OpenAI Chat Completions API')
  })

  test('normalizes response_format to the supported JSON mode shape', () => {
    const payload = parseOpenAIChatPayload({ ...baseChat, response_format: { type: 'json_object', schema: { type: 'object' } } })
    expect(payload.response_format).toEqual({ type: 'json_object' })
  })

  test.each([
    { name: 'rejects malformed completion option types', patches: [{ n: '2' }, { seed: '42' }] },
    { name: 'rejects unsupported response_format shapes', patches: [{ response_format: { type: 'json_schema' } }] },
    { name: 'rejects out-of-range preserved sampling controls', patches: [{ frequency_penalty: 3 }, { logit_bias: { hello: 5 } }, { logit_bias: { 123: 101 } }] },
    {
      name: 'tool_choice.function must reference a declared tool',
      patches: [{
        tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
        tool_choice: { type: 'function', function: { name: 'write_file' } },
      }],
    },
  ])('$name', ({ patches }) => {
    for (const patch of patches)
      expect(() => parseOpenAIChatPayload({ ...baseChat, ...patch })).toThrow('Invalid request payload')
  })

  test('logit_bias key regex mismatch surfaces inner detail (zod invalid_key recursion)', () => {
    try {
      parseOpenAIChatPayload({ ...baseChat, logit_bias: { hello: 5 } })
    }
    catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
      const details = (error as HTTPError).body.error.details ?? []
      expect(details.some(d => Array.isArray(d.path) && d.path.includes('logit_bias') && d.path.includes('hello') && /pattern|regex|\d/.test(d.message))).toBe(true)
      return
    }
    throw new Error('Expected validation to fail')
  })
})

describe('Decisions payload validation', () => {
  const decisionsRequest = (overrides: Record<string, unknown> = {}) => ({
    model: 'microsoft-decision-1',
    input: 'Customer wants a refund.',
    questions: [{ type: 'predicate', instructions: 'Is the customer asking for a refund?' }],
    ...overrides,
  })

  function expectDecisionsInvalid(payload: unknown, messageIncludes?: string) {
    try {
      parseDecisionsRequest(payload)
    }
    catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
      const httpError = error as HTTPError
      expect(httpError.status).toBe(400)
      expect(httpError.body.error.type).toBe('invalid_request_error')
      expect(httpError.body.error.param).toBe('openai.decisions')
      if (messageIncludes)
        expect(httpError.body.error.details?.some(d => d.message.includes(messageIncludes))).toBe(true)
      return
    }
    throw new Error('Expected Decisions payload validation to fail')
  }

  test('accepts a minimal Decisions request', () => {
    const parsed = parseDecisionsRequest(decisionsRequest())
    expect(parsed.model).toBe('microsoft-decision-1')
    expect(parsed.questions).toEqual([{ type: 'predicate', instructions: 'Is the customer asking for a refund?' }])
  })

  test('accepts empty evidence, names, and instructions', () => {
    const parsed = parseDecisionsRequest(decisionsRequest({ input: '', questions: [{ type: 'predicate', name: '', instructions: '' }] }))
    expect(parsed.input).toBe('')
    expect(parsed.questions[0]).toEqual({ type: 'predicate', name: '', instructions: '' })
  })

  test.each([
    {
      name: 'rejects empty and over-limit question arrays',
      cases: [
        { questions: [] },
        { questions: Array.from({ length: 401 }).fill({ type: 'predicate', instructions: 'Is it?' }) },
      ],
    },
    {
      name: 'rejects choice and score cardinality violations',
      cases: [
        { questions: [{ type: 'choice', instructions: 'Pick one.', choices: [{ value: 'only' }] }] },
        { questions: [{ type: 'choice', instructions: 'Pick one.', choices: Array.from({ length: 256 }, (_, i) => ({ value: `choice-${i}` })) }] },
        { questions: [{ type: 'score', instructions: 'Rate it.', levels: [{ label: 'only' }] }] },
        { questions: [{ type: 'score', instructions: 'Rate it.', levels: Array.from({ length: 11 }, (_, i) => ({ label: `level-${i}` })) }] },
      ],
    },
    {
      name: 'rejects stream, unknown fields, and box questions',
      cases: [
        { stream: false },
        { questions: [{ type: 'predicate', instructions: 'Is it?', extra: true }] },
        { questions: [{ type: 'box', instructions: 'Where is it?' }] },
      ],
    },
    { name: 'rejects an empty model after payload parsing', cases: [{ model: '' }] },
  ])('$name', ({ cases }) => {
    for (const patch of cases)
      expectDecisionsInvalid(decisionsRequest(patch))
  })

  test('accepts the public optional fields for the policy layer', () => {
    const parsed = parseDecisionsRequest(decisionsRequest({
      safety_identifier: 'user-1',
      prompt_cache_key: 'cache-key',
      prompt_cache_options: { mode: 'explicit' },
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: 'hello', prompt_cache_breakpoint: { mode: 'explicit' } },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
        ],
      }],
    }))
    expect(parsed).toMatchObject({ safety_identifier: 'user-1', prompt_cache_key: 'cache-key' })
    expect(parsed.input).toHaveLength(1)
  })

  test('accepts legal JSON evidence and rejects over-limit JSON', () => {
    const parsed = parseDecisionsRequest(decisionsRequest({
      input: [{ role: 'user', content: [{ type: 'input_json', data: { ticket: { id: 1 }, tags: ['a', 'b'] } }] }],
    }))
    expect(parsed.input).toHaveLength(1)

    let nested: Record<string, unknown> = { leaf: true }
    for (let i = 0; i < 33; i++) nested = { nested }
    expectDecisionsInvalid(decisionsRequest({
      input: [{ role: 'user', content: [{ type: 'input_json', data: nested }] }],
    }), 'container levels')
  })

  test('preserves an own __proto__ key in JSON evidence', () => {
    const evidence = JSON.parse('{"__proto__":{"flag":true},"ticket":1}') as Record<string, unknown>
    const parsed = parseDecisionsRequest(decisionsRequest({
      input: [{ role: 'user', content: [{ type: 'input_json', data: evidence }] }],
    }))
    const parsedEvidence = JSON.parse(JSON.stringify(parsed.input)) as Array<{ content: Array<{ data: Record<string, unknown> }> }>
    const data = parsedEvidence[0].content[0].data
    expect(Object.hasOwn(data, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(data, '__proto__')?.value).toEqual({ flag: true })
  })
})

describe('withTranslationErrors', () => {
  test('carries the TranslationFailure kind into the error body', () => {
    let thrown: unknown
    try {
      withTranslationErrors(() => {
        throw new TranslationFailure('nope', { status: 400, kind: 'unsupported_service_tier' })
      })
    }
    catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(HTTPError)
    const httpError = thrown as HTTPError
    expect(httpError.status).toBe(400)
    expect(httpError.body.error).toMatchObject({ type: 'translation_error', code: 'unsupported_service_tier' })
  })

  test('passes non-TranslationFailure errors through untouched', () => {
    const sentinel = new Error('unrelated')
    expect(() => withTranslationErrors(() => {
      throw sentinel
    })).toThrow(sentinel)
  })
})
