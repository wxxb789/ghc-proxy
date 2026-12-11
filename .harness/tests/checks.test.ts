import type { NodeProbe } from '../checks/lint'

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test } from 'bun:test'
import { harnessEntries, packagedFiles } from '../checks/build'
import {
  enginesNodeUnavailable,
  eolViolations,
  evaluateEnginesNode,
  gitleaksUnavailable,
  inspectLockfile,
  parseEolOutput,
  parseNodeProbe,
  parseNullDelimitedPaths,
  stageWorkingTreeFiles,
} from '../checks/lint'
import { readVersion, verifySha256 } from '../lib/install-gitleaks'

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

describe('lockfile hygiene check', () => {
  test('accepts a clean registry-neutral bun.lock with sha512 hashes', () => {
    const clean = [
      '{',
      '  "lockfileVersion": 1,',
      '  "packages": {',
      '    "zod": ["zod@4.6.7", "", {}, "sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg=="],',
      '  }',
      '}',
    ].join('\n')
    expect(inspectLockfile(clean)).toEqual([])
  })

  test('flags corporate mirror URLs, internal tarballs, non-neutral URLs, and sha1 hashes', () => {
    const dirty = [
      '"a": ["a@1.0.0", "https://ms-feed.pkgs.visualstudio.com/a.tgz", {}, "sha512-ok=="],',
      '"b": ["b@1.0.0", "https://pkgs.dev.azure.com/org/b.tgz", {}, "sha512-ok=="],',
      '"c": ["c@1.0.0", "https://dev.azure.com/org/c.tgz", {}, "sha512-ok=="],',
      '"d": ["d@1.0.0", "https://packagefeedproxy.microsoft.io/npm/d.tgz", {}, "sha512-ok=="],',
      'tarball: https://internal.corp.example/pkg.tgz',
      '"f": ["f@1.0.0", "https://registry.npmjs.org/f/-/f-1.0.0.tgz", {}, "sha512-ok=="],',
      '"e": ["e@1.0.0", "", {}, "sha1-tbcaJaTRavokglkt36YvzMYLx9E="],',
    ].join('\n')
    const violations = inspectLockfile(dirty)
    expect(violations).toHaveLength(7)
    expect(violations[0]).toContain('visualstudio.com')
    expect(violations[1]).toContain('dev.azure.com')
    expect(violations[2]).toContain('dev.azure.com')
    expect(violations[3]).toContain('packagefeedproxy')
    expect(violations[4]).toContain('internal tarball')
    expect(violations[5]).toContain('non-neutral registry URL')
    expect(violations[6]).toContain('SHA-1')
  })
})

describe('secrets check', () => {
  test('skips locally when gitleaks is missing and fails closed in CI', () => {
    expect(gitleaksUnavailable('gitleaks is not on PATH', false).status).toBe('SKIP')
    const ciResult = gitleaksUnavailable('gitleaks is not on PATH', true)
    expect(ciResult.status).toBe('FAIL')
    expect(ciResult.detail).toContain('CI requires gitleaks')
  })

  test('stages only listed working-tree files and ignores unlisted/gitignored files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghc-secrets-root-'))
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'ghc-secrets-stage-'))
    try {
      fs.mkdirSync(path.join(root, 'src'), { recursive: true })
      fs.mkdirSync(path.join(root, 'dist'), { recursive: true })
      fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export const ok = true\n')
      fs.writeFileSync(path.join(root, 'dist', 'bundle.mjs'), 'ghp_123456789012345678901234567890123456\n')
      fs.writeFileSync(path.join(root, '.env'), 'SECRET=ignored\n')

      const files = parseNullDelimitedPaths('src/app.ts\0deleted.ts\0')
      expect(files).toEqual(['src/app.ts', 'deleted.ts'])
      const count = stageWorkingTreeFiles(root, files, staging)
      expect(count).toBe(1)
      expect(fs.existsSync(path.join(staging, 'src', 'app.ts'))).toBe(true)
      expect(fs.existsSync(path.join(staging, 'dist', 'bundle.mjs'))).toBe(false)
      expect(fs.existsSync(path.join(staging, '.env'))).toBe(false)
    }
    finally {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(staging, { recursive: true, force: true })
    }
  })
})

describe('install-gitleaks helpers', () => {
  test('readVersion returns empty string without throwing when binary is missing', () => {
    const missing = path.join(os.tmpdir(), 'ghc-missing-gitleaks-bin', 'gitleaks')
    expect(readVersion(missing)).toBe('')
  })

  test('verifySha256 accepts matching digest and rejects tampered bytes', () => {
    const payload = new TextEncoder().encode('gitleaks-archive-bytes')
    const expected = crypto.createHash('sha256').update(payload).digest('hex')
    expect(verifySha256(payload, expected)).toEqual({ ok: true })
    expect(verifySha256(new TextEncoder().encode('tampered'), expected)).toEqual({
      ok: false,
      actual: crypto.createHash('sha256').update('tampered').digest('hex'),
    })
  })
})
