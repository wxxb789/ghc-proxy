import { describe, expect, test } from 'bun:test'

import { resolveBindHostname } from '~/start'

describe('listener bind address', () => {
  test('defaults to loopback', () => {
    expect(resolveBindHostname(undefined, false)).toBe('127.0.0.1')
    expect(resolveBindHostname('  ', false)).toBe('127.0.0.1')
  })

  test('honors an explicit LAN bind for a GitHub target', () => {
    expect(resolveBindHostname('0.0.0.0', false)).toBe('0.0.0.0')
    expect(resolveBindHostname('192.168.1.10', false)).toBe('192.168.1.10')
  })

  test('never lets an M365-only target leave loopback', () => {
    expect(resolveBindHostname('0.0.0.0', true)).toBe('127.0.0.1')
    expect(resolveBindHostname('192.168.1.10', true)).toBe('127.0.0.1')
  })
})
