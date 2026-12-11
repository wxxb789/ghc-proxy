import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, test } from 'bun:test'

import {
  hasBatchMetacharacters,
  normalizeOutput,
  resolveExecutable,
  runCommand,
  validateInvocation,
} from '../lib/process'

const tempDirectories: string[] = []

function makeTempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ghc-harness-process-'))
  tempDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})

describe('line endings and executables', () => {
  test('normalizes CRLF and bare CR to LF', () => {
    expect(normalizeOutput('a\r\nb\rc')).toBe('a\nb\nc')
  })

  test('prefers PATHEXT candidates over extensionless POSIX shims on Windows', () => {
    const directory = makeTempDirectory()
    fs.writeFileSync(path.join(directory, 'tool.exe'), '')
    fs.writeFileSync(path.join(directory, 'tool.cmd'), '')
    fs.writeFileSync(path.join(directory, 'tool'), '')

    const options = {
      platform: 'win32' as const,
      env: { Path: `"${directory}"`, PATHEXT: '.EXE;.CMD' },
    }
    expect(resolveExecutable('tool', options)?.toLowerCase()).toBe(path.join(directory, 'tool.exe').toLowerCase())

    fs.rmSync(path.join(directory, 'tool.exe'))
    expect(resolveExecutable('tool', options)?.toLowerCase()).toBe(path.join(directory, 'tool.cmd').toLowerCase())

    fs.rmSync(path.join(directory, 'tool.cmd'))
    expect(resolveExecutable('tool', options)?.toLowerCase()).toBe(path.join(directory, 'tool').toLowerCase())
  })

  test('handles case-insensitive PATH and PATHEXT keys', () => {
    const directory = makeTempDirectory()
    fs.writeFileSync(path.join(directory, 'tool.exe'), '')
    expect(resolveExecutable('tool', {
      platform: 'win32',
      env: { PATH: directory, pathext: '.exe' },
    })?.toLowerCase()).toBe(path.join(directory, 'tool.exe').toLowerCase())
  })

  test('does not apply PATHEXT on POSIX', () => {
    const directory = makeTempDirectory()
    fs.writeFileSync(path.join(directory, 'tool.exe'), '')
    expect(resolveExecutable('tool', { platform: 'linux', env: { PATH: directory } })).toBeUndefined()
  })

  test('returns undefined for a missing executable', () => {
    const directory = makeTempDirectory()
    expect(resolveExecutable('missing-tool', {
      platform: 'win32',
      env: { PATH: directory, PATHEXT: '.EXE' },
    })).toBeUndefined()
  })
})

describe('Windows batch shims', () => {
  test('rejects shell metacharacters only for .cmd and .bat shims', () => {
    const cmd = path.join('C:', 'tools', 'tool.cmd')
    const exe = path.join('C:', 'tools', 'tool.exe')

    expect(validateInvocation(cmd, ['safe argument'], 'win32')).toBeUndefined()
    expect(validateInvocation(cmd, ['a&b'], 'win32')).toContain('metacharacters')
    expect(validateInvocation(exe, ['a&b'], 'win32')).toBeUndefined()
    expect(validateInvocation(cmd, ['a&b'], 'linux')).toBeUndefined()

    expect(hasBatchMetacharacters(['a|b'])).toBe(true)
    expect(hasBatchMetacharacters(['a b'])).toBe(false)
  })
})

describe('subprocess plumbing', () => {
  test('normalizes child CRLF output', async () => {
    const result = await runCommand(
      [process.execPath, '-e', 'process.stdout.write(\'a\\r\\nb\')'],
      { cwd: makeTempDirectory(), timeoutMs: 30_000 },
    )
    expect(result.exitCode).toBe(0)
    expect(result.timedOut).toBe(false)
    expect(result.setupError).toBeUndefined()
    expect(result.stdout).toBe('a\nb')
  })

  test('kills a timed-out child and reports the timeout', async () => {
    // Real clock is the subject: this exercises the subprocess deadline and
    // process-tree kill, which fake timers cannot drive across a child process.
    const started = performance.now()
    const result = await runCommand(
      [process.execPath, '-e', 'setTimeout(() => {}, 60000)'],
      { cwd: makeTempDirectory(), timeoutMs: 150 },
    )
    const elapsed = performance.now() - started
    expect(result.timedOut).toBe(true)
    expect(result.stderr).toContain('timed out')
    expect(elapsed).toBeLessThan(10_000)
  })

  test('reports a missing executable without throwing', async () => {
    const result = await runCommand(['ghc-harness-missing-tool', '--version'], {
      cwd: makeTempDirectory(),
    })
    expect(result.setupError).toContain('not found')
    expect(result.exitCode).toBeNull()
  })
})
