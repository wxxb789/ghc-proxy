import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import consola, { LogLevels } from 'consola'

import { debugJson } from '~/lib/debug-log'

const originalLevel = consola.level
const originalDebug = consola.debug

let logged: Array<Array<unknown>>

beforeEach(() => {
  logged = []
  consola.debug = ((...args: Array<unknown>) => {
    logged.push(args)
  }) as typeof consola.debug
})

afterEach(() => {
  consola.level = originalLevel
  consola.debug = originalDebug
})

function valueThatThrowsWhenSerialized() {
  return {
    toJSON() {
      throw new Error('serialized eagerly')
    },
  }
}

describe('debugJson', () => {
  test('does not serialize when debug logging is off', () => {
    consola.level = LogLevels.info

    expect(() => debugJson('payload:', valueThatThrowsWhenSerialized())).not.toThrow()
    expect(logged).toHaveLength(0)
  })

  test('serializes and logs once debug logging is on', () => {
    consola.level = LogLevels.debug

    debugJson('payload:', { model: 'gpt-5.4' })

    expect(logged).toEqual([['payload:', '{"model":"gpt-5.4"}']])
  })

  test('honors indentation and tail formatting', () => {
    consola.level = LogLevels.debug

    debugJson('indented:', { model: 'gpt-5.4' }, { space: 2 })
    debugJson('tail:', 'abcdefghij', { tail: 4 })

    expect(logged[0]?.[1]).toBe('{\n  "model": "gpt-5.4"\n}')
    expect(logged[1]?.[1]).toBe('hij"')
  })

  test('renders undefined instead of dropping the log line', () => {
    consola.level = LogLevels.debug

    debugJson('value:', undefined)

    expect(logged).toEqual([['value:', 'undefined']])
  })
})
