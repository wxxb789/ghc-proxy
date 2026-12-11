import type { NodeProbe } from '../checks/lint'

import { describe, expect, test } from 'bun:test'
import { harnessEntries, packagedFiles } from '../checks/build'
import { enginesNodeUnavailable, eolViolations, evaluateEnginesNode, parseEolOutput, parseNodeProbe } from '../checks/lint'

const ltsProbe: NodeProbe = { major: 26, version: '26.15.0', lts: 'Krypton' }

describe('eol check', () => {
  test('flags CRLF and mixed index entries', () => {
    const output = [
      'i/lf    w/lf    attr/                 \tdocs/readme.md',
      'i/crlf  w/crlf  attr/                 \tdocs/crlf.md',
      'i/mixed w/mixed attr/                 \tdocs/mixed.md',
      'i/crlf  w/crlf  attr/                 \tdocs/with space.md',
      'i/none  w/none  attr/                 \tassets/blob.bin',
    ].join('\n')

    const entries = parseEolOutput(output)
    expect(entries).toHaveLength(5)
    expect(entries[3].path).toBe('docs/with space.md')
    expect(eolViolations(entries).map(entry => entry.path)).toEqual([
      'docs/crlf.md',
      'docs/mixed.md',
      'docs/with space.md',
    ])
  })

  test('accepts an all-LF index', () => {
    const output = [
      'i/lf    w/lf    attr/                 \tsrc/main.ts',
      'i/none  w/none  attr/                 \tassets/blob.bin',
    ].join('\n')
    expect(eolViolations(parseEolOutput(output))).toEqual([])
  })

  test('ignores malformed lines instead of treating them as passes', () => {
    expect(parseEolOutput('')).toEqual([])
    expect(parseEolOutput('not a git eol line')).toEqual([])
  })
})

describe('engines.node check', () => {
  test('passes when engines.node matches the running LTS major', () => {
    const result = evaluateEnginesNode('>=26', ltsProbe)
    expect(result.status).toBe('PASS')
    expect(result.detail).toContain('>=26')
  })

  test('fails when engines.node is stale', () => {
    const result = evaluateEnginesNode('>=24', ltsProbe)
    expect(result.status).toBe('FAIL')
    expect(result.detail).toContain('>=26')
  })

  test('fails when engines.node is missing or not a floor constraint', () => {
    expect(evaluateEnginesNode(undefined, ltsProbe).status).toBe('FAIL')
    expect(evaluateEnginesNode('26', ltsProbe).status).toBe('FAIL')
    expect(evaluateEnginesNode('^26.1.0', ltsProbe).status).toBe('FAIL')
  })

  test('skips on a non-LTS Node release', () => {
    const result = evaluateEnginesNode('>=26', { ...ltsProbe, lts: null })
    expect(result.status).toBe('SKIP')
    expect(result.detail).toContain('not an LTS')
  })

  test('fails closed for a non-LTS Node release in CI', () => {
    expect(evaluateEnginesNode('>=26', { ...ltsProbe, lts: null }, true).status).toBe('FAIL')
    expect(enginesNodeUnavailable('node is not on PATH', true).status).toBe('FAIL')
    expect(enginesNodeUnavailable('node is not on PATH', false).status).toBe('SKIP')
  })

  test('parses the node probe payload', () => {
    expect(parseNodeProbe('{"version":"26.1.0","lts":"Krypton"}')).toEqual({
      major: 26,
      version: '26.1.0',
      lts: 'Krypton',
    })
    expect(parseNodeProbe('{"version":"27.0.0","lts":null}')).toEqual({
      major: 27,
      version: '27.0.0',
      lts: null,
    })
    expect(parseNodeProbe('not json')).toBeUndefined()
    expect(parseNodeProbe('{"version":"broken","lts":null}')).toBeUndefined()
  })
})

describe('package contents check', () => {
  test('detects harness entries in a pack manifest', () => {
    const output = JSON.stringify([{
      files: [
        { path: 'dist/main.mjs' },
        { path: '.harness/lib/process.ts' },
      ],
    }])
    const files = packagedFiles(output)
    expect(files).not.toBeUndefined()
    expect(harnessEntries(files ?? [])).toEqual(['.harness/lib/process.ts'])
  })

  test('rejects malformed pack JSON', () => {
    expect(packagedFiles('not json')).toBeUndefined()
  })
})
