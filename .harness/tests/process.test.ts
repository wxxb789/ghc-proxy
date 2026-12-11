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

function envWithPath(directory: string, pathext = '.CMD'): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase()
    if (upper === 'PATH' || upper === 'PATHEXT')
      continue
    env[key] = value
  }
  env.PATH = directory
  env.PATHEXT = pathext
  return env
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})

describe('line endings and executables', () => {
  test('normalizes CRLF and bare CR to LF', () => {
    expect(normalizeOutput('a\r\nb\rc')).toBe('a\nb\nc')
  })

  test('honors PATHEXT order and never falls back to an extensionless shim', () => {
    const directory = makeTempDirectory()
    fs.writeFileSync(path.join(directory, 'tool.cmd'), '')
    fs.writeFileSync(path.join(directory, 'tool.exe'), '')
    fs.writeFileSync(path.join(directory, 'tool'), '')

    const options = {
      platform: 'win32' as const,
      env: { Path: `"${directory}"`, PATHEXT: '.cmd;.exe' },
    }
    expect(resolveExecutable('tool', options)).toBe(path.join(directory, 'tool.cmd'))

    fs.rmSync(path.join(directory, 'tool.cmd'))
    expect(resolveExecutable('tool', options)).toBe(path.join(directory, 'tool.exe'))

    fs.rmSync(path.join(directory, 'tool.exe'))
    expect(resolveExecutable('tool', options)).toBeUndefined()
  })

  test('handles case-insensitive PATH and PATHEXT keys', () => {
    const directory = makeTempDirectory()
    fs.writeFileSync(path.join(directory, 'tool.exe'), '')
    expect(resolveExecutable('tool', {
      platform: 'win32',
      env: { PATH: directory, pathext: '.exe' },
    })?.toLowerCase()).toBe(path.join(directory, 'tool.exe').toLowerCase())
  })

  test('preserves PATHEXT casing instead of inventing lowercase variants', () => {
    const directory = makeTempDirectory()
    const tool = path.join(directory, 'tool.exe')
    const isFile = (candidate: string) => candidate === tool

    expect(resolveExecutable('tool', {
      platform: 'win32',
      env: { PATH: directory, PATHEXT: '.EXE' },
      isFile,
    })).toBeUndefined()
    expect(resolveExecutable('tool', {
      platform: 'win32',
      env: { PATH: directory, PATHEXT: '.exe' },
      isFile,
    })).toBe(tool)
  })

  test('prefers the exact-case PATH over a conflicting Path', () => {
    const other = makeTempDirectory()
    const custom = makeTempDirectory()
    fs.writeFileSync(path.join(custom, 'tool.cmd'), '')

    expect(resolveExecutable('tool', {
      platform: 'win32',
      env: { Path: other, PATH: custom, PATHEXT: '.cmd' },
    })).toBe(path.join(custom, 'tool.cmd'))

    expect(resolveExecutable('tool', {
      platform: 'win32',
      env: { Path: other, path: custom, PATHEXT: '.cmd' },
    })).toBe(path.join(custom, 'tool.cmd'))
  })

  test('probes PATHEXT for dotted executable names', () => {
    const directory = makeTempDirectory()
    const bin = path.join(directory, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'my.tool.cmd'), '')
    fs.writeFileSync(path.join(directory, 'python3.12.exe'), '')

    expect(resolveExecutable('./bin/my.tool', {
      platform: 'win32',
      env: { PATH: '', PATHEXT: '.cmd' },
      cwd: directory,
    })).toBe(path.join(bin, 'my.tool.cmd'))

    expect(resolveExecutable('python3.12', {
      platform: 'win32',
      env: { PATH: directory, PATHEXT: '.exe' },
    })).toBe(path.join(directory, 'python3.12.exe'))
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

  test('resolves path-qualified Windows commands through PATHEXT', () => {
    const directory = makeTempDirectory()
    const bin = path.join(directory, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'eslint.cmd'), '')
    fs.writeFileSync(path.join(bin, 'eslint'), '')

    const options = {
      platform: 'win32' as const,
      env: { PATH: '', PATHEXT: '.cmd' },
      cwd: directory,
    }
    expect(resolveExecutable('./bin/eslint', options)).toBe(path.join(bin, 'eslint.cmd'))

    fs.rmSync(path.join(bin, 'eslint.cmd'))
    expect(resolveExecutable('./bin/eslint', options)).toBeUndefined()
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

  test('resolves executables from options.env PATH', async () => {
    const directory = makeTempDirectory()
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(directory, 'env-tool.cmd'), '@echo env-ok\r\n')
    }
    else {
      const tool = path.join(directory, 'env-tool')
      fs.writeFileSync(tool, '#!/bin/sh\necho env-ok\n')
      fs.chmodSync(tool, 0o755)
    }

    const result = await runCommand(['env-tool'], {
      cwd: directory,
      env: envWithPath(directory),
      timeoutMs: 30_000,
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('env-ok')
  })
})
