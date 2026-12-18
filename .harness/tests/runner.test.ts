import type { CheckSpec, ExecutedCheck, Status } from '../lib/types'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { afterEach, describe, expect, test } from 'bun:test'
import { CHECKS } from '../check'
import { finalize, gateLine, renderHuman, renderJson, REPO_ROOT } from '../lib/runner'
import { CI_GROUPS } from '../lib/types'

const CHECK_TS = path.join(REPO_ROOT, '.harness', 'check.ts')
const tempDirectories: string[] = []

function makeTempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ghc-harness-runner-'))
  tempDirectories.push(directory)
  return directory
}

function decode(value: Uint8Array): string {
  return new TextDecoder().decode(value).replaceAll('\r\n', '\n')
}

function runCli(args: readonly string[], cwd: string) {
  const result = Bun.spawnSync([process.execPath, CHECK_TS, ...args], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
    exitCode: result.exitCode,
  }
}

function fakeSpec(id: string, optional = false): CheckSpec {
  return {
    id,
    title: `Check ${id}`,
    groups: ['test'],
    optional,
    run: () => ({ status: 'PASS', detail: 'ok' }),
  }
}

function fakeCheck(spec: CheckSpec, status: Status, ms = 1): ExecutedCheck {
  return { spec, status, detail: `${status} detail`, ms, lines: [`${status} line`] }
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})

describe('runner invocation', () => {
  test('lists every check and group from the repo root, a subdirectory, and TEMP', () => {
    const workingDirectories = [REPO_ROOT, path.join(REPO_ROOT, 'src'), makeTempDirectory()]
    for (const cwd of workingDirectories) {
      const result = runCli(['--list'], cwd)
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toBe('')
      for (const spec of CHECKS)
        expect(result.stdout).toContain(spec.id)
      for (const group of CI_GROUPS)
        expect(result.stdout).toContain(group)
    }
  })

  test('emits the JSON schema for a real group', () => {
    const result = runCli(['--json', '--group', 'lint'], REPO_ROOT)
    expect([0, 1]).toContain(result.exitCode)
    expect(result.stderr).toBe('')

    const parsed = JSON.parse(result.stdout) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(['schema_version', 'ok', 'partial', 'checks'])
    expect(parsed.schema_version).toBe(1)
    expect(Array.isArray(parsed.partial)).toBe(true)

    const checks = parsed.checks as Array<Record<string, unknown>>
    expect(checks.map(check => check.id)).toEqual(['eslint', 'engines-node', 'eol', 'lockfile', 'loc', 'secrets', 'ci-parity'])
    for (const check of checks) {
      expect(Object.keys(check)).toEqual(['id', 'status', 'detail', 'ms'])
      expect(['PASS', 'FAIL', 'SKIP', 'BOUNDARY']).toContain(String(check.status))
      expect(typeof check.detail).toBe('string')
      expect(typeof check.ms).toBe('number')
    }
    expect(parsed.ok).toBe(result.exitCode === 0)
  }, 120_000)

  test('prints usage for --help alone', () => {
    const result = runCli(['--help'], REPO_ROOT)
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('Usage: bun .harness/check.ts')
    expect(result.stdout).toContain('Groups:')
  })

  const rejected: Array<{ name: string, args: string[], message: string }> = [
    { name: 'an unknown group', args: ['--group', 'nope'], message: 'unknown group' },
    { name: 'duplicate groups', args: ['--group', 'lint', '--group', 'build'], message: 'only once' },
    { name: 'a missing group value', args: ['--group'], message: 'requires a value' },
    { name: '--help with another flag', args: ['--help', '--bogus'], message: 'alone' },
    { name: '--list with a group', args: ['--list', '--group', 'lint'], message: 'alone' },
    { name: '--list with --json', args: ['--list', '--json'], message: 'alone' },
    { name: 'an unknown argument', args: ['--bogus'], message: 'unknown argument' },
  ]

  for (const item of rejected) {
    test(`rejects ${item.name} with exit 2`, () => {
      const result = runCli(item.args, REPO_ROOT)
      expect(result.exitCode).toBe(2)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain(item.message)
    })
  }
})

describe('verdict contract', () => {
  test('rewrites non-PASS statuses on required checks before counting', () => {
    const verdict = finalize([
      fakeCheck(fakeSpec('required'), 'SKIP'),
      fakeCheck(fakeSpec('optional', true), 'SKIP'),
    ])

    expect(verdict.checks[0].status).toBe('FAIL')
    expect(verdict.checks[1].status).toBe('SKIP')
    expect(verdict.partial).toEqual(['optional'])
    expect(verdict.failed).toBe(1)
    expect(verdict.skipped).toBe(1)
    expect(verdict.ok).toBe(false)
    expect(gateLine(verdict)).toBe('GATE: FAIL')
  })

  test('keeps optional BOUNDARY partial and passes', () => {
    const verdict = finalize([
      fakeCheck(fakeSpec('required'), 'PASS'),
      fakeCheck(fakeSpec('boundary', true), 'BOUNDARY'),
    ])

    expect(verdict.ok).toBe(true)
    expect(verdict.partial).toEqual(['boundary'])
    expect(gateLine(verdict)).toBe('GATE: PASS (partial: boundary)')
  })

  test('fails the gate when an optional check returns FAIL', () => {
    const verdict = finalize([fakeCheck(fakeSpec('engines-node', true), 'FAIL')])
    expect(verdict.ok).toBe(false)
    expect(verdict.failed).toBe(1)
    expect(gateLine(verdict)).toBe('GATE: FAIL')
  })

  test('fails when zero checks executed', () => {
    const verdict = finalize([])
    expect(verdict.ok).toBe(false)
    expect(verdict.checks).toEqual([])
    expect(gateLine(verdict)).toBe('GATE: FAIL')
    expect(renderHuman(undefined, verdict)).toContain('no checks executed')
  })

  test('fails closed when all checks return optional SKIP or BOUNDARY', () => {
    const skipVerdict = finalize([fakeCheck(fakeSpec('optional-skip', true), 'SKIP')])
    expect(skipVerdict.ok).toBe(false)
    expect(skipVerdict.passed).toBe(0)
    expect(skipVerdict.failed).toBe(0)
    expect(skipVerdict.skipped).toBe(1)
    expect(skipVerdict.partial).toEqual(['optional-skip'])
    expect(gateLine(skipVerdict)).toBe('GATE: FAIL')
    expect(renderHuman(undefined, skipVerdict)).toContain('no checks executed')

    const mixedVerdict = finalize([
      fakeCheck(fakeSpec('opt-a', true), 'SKIP'),
      fakeCheck(fakeSpec('opt-b', true), 'BOUNDARY'),
    ])
    expect(mixedVerdict.ok).toBe(false)
    expect(gateLine(mixedVerdict)).toBe('GATE: FAIL')
    expect(JSON.parse(renderJson(mixedVerdict)).ok).toBe(false)
  })

  test('renders timing slowest first', () => {
    const verdict = finalize([
      fakeCheck(fakeSpec('fast'), 'PASS', 100),
      fakeCheck(fakeSpec('slow'), 'PASS', 2_000),
    ])
    const human = renderHuman(undefined, verdict)
    const slow = human.indexOf('2.0s  slow')
    const fast = human.indexOf('0.1s  fast')
    expect(slow).toBeGreaterThan(-1)
    expect(fast).toBeGreaterThan(-1)
    expect(slow).toBeLessThan(fast)
  })

  test('bounds total failure output', () => {
    const noisy = fakeCheck(fakeSpec('noisy'), 'FAIL')
    const verdict = finalize([{ ...noisy, lines: Array.from({ length: 200 }, (_, index) => `line ${index}`) }])
    const human = renderHuman(undefined, verdict)
    const failureRows = human.split('\n').filter(line => line.startsWith('  line '))
    expect(failureRows).toHaveLength(120)
  })

  test('prints failure lines directly under their FAIL line', () => {
    const failed = fakeCheck(fakeSpec('noisy'), 'FAIL')
    const human = renderHuman(undefined, finalize([failed]))
    const lines = human.split('\n')
    const failIndex = lines.findIndex(line => line.startsWith('FAIL  Check noisy'))
    expect(failIndex).toBeGreaterThan(-1)
    expect(lines[failIndex + 1]).toBe('  FAIL line')
  })

  test('reports rewritten statuses and partial ids in JSON', () => {
    const verdict = finalize([
      fakeCheck(fakeSpec('required'), 'SKIP'),
      fakeCheck(fakeSpec('optional', true), 'SKIP'),
    ])
    const parsed = JSON.parse(renderJson(verdict)) as Record<string, unknown>
    expect(parsed.ok).toBe(false)
    expect(parsed.partial).toEqual(['optional'])
    const checks = parsed.checks as Array<Record<string, unknown>>
    expect(checks.map(check => check.status)).toEqual(['FAIL', 'SKIP'])
  })
})
