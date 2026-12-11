import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, test } from 'bun:test'

import {
  buildSpawnArgs,
  hasBatchMetacharacters,
  normalizeOutput,
  resolveExecutable,
  runCommand,
  validateInvocation,
} from '../lib/process'

const tempDirectories: string[] = []

function makeTempDirectory(prefix = 'ghc-harness-process-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirectories.push(directory)
  return directory
}

function envWithPath(directory: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === 'PATH')
      continue
    env[key] = value
  }
  env.PATH = directory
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

  test('resolves executables from quoted PATH and ignores extensionless shims on Windows', () => {
    const directory = makeTempDirectory()
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(directory, 'tool.cmd'), '')
      fs.writeFileSync(path.join(directory, 'tool'), '')

      expect(resolveExecutable('tool', { env: { Path: `"${directory}"` } }))
        .toBe(path.join(directory, 'tool.cmd'))

      fs.rmSync(path.join(directory, 'tool.cmd'))
      expect(resolveExecutable('tool', { env: { Path: `"${directory}"` } })).toBeUndefined()
    }
    else {
      const tool = path.join(directory, 'tool')
      fs.writeFileSync(tool, '#!/bin/sh\nexit 0\n')
      fs.chmodSync(tool, 0o755)
      expect(resolveExecutable('tool', { env: { PATH: directory } })).toBe(tool)
    }
  })

  test('prefers exact-case PATH over a conflicting Path key', () => {
    const other = makeTempDirectory()
    const custom = makeTempDirectory()
    const filename = process.platform === 'win32' ? 'tool.cmd' : 'tool'
    const filePath = path.join(custom, filename)
    fs.writeFileSync(filePath, process.platform === 'win32' ? '' : '#!/bin/sh\n')
    if (process.platform !== 'win32')
      fs.chmodSync(filePath, 0o755)

    expect(resolveExecutable('tool', { env: { Path: other, PATH: custom } })).toBe(filePath)
  })

  test('does not fall back to process.cwd() for relative paths when cwd is omitted', () => {
    const directory = makeTempDirectory()
    const bin = path.join(directory, 'bin')
    fs.mkdirSync(bin)
    const filename = process.platform === 'win32' ? 'reltool.cmd' : 'reltool'
    const filePath = path.join(bin, filename)
    fs.writeFileSync(filePath, process.platform === 'win32' ? '' : '#!/bin/sh\n')
    if (process.platform !== 'win32')
      fs.chmodSync(filePath, 0o755)

    expect(resolveExecutable('./bin/reltool', { env: { PATH: '' } })).toBeUndefined()
    expect(resolveExecutable('./bin/reltool', { env: { PATH: '' }, cwd: directory })).toBe(filePath)
  })

  test('returns undefined for a missing executable', () => {
    expect(resolveExecutable('ghc-harness-definitely-missing', { env: { PATH: makeTempDirectory() } }))
      .toBeUndefined()
  })
})

describe('Windows batch shims', () => {
  test('rejects shell metacharacters only for .cmd and .bat shims', () => {
    const cmd = path.join('C:', 'tools', 'tool.cmd')
    const exe = path.join('C:', 'tools', 'tool.exe')

    expect(validateInvocation(cmd, ['safe argument'], 'win32')).toBeUndefined()
    expect(validateInvocation(cmd, ['a&b'], 'win32')).toContain('metacharacters')
    expect(validateInvocation(path.join('C:', 'bad&dir', 'tool.cmd'), ['ok'], 'win32')).toContain('shim path')
    expect(validateInvocation(path.join('C:', 'bad&dir', 'tool.exe'), ['ok'], 'win32')).toBeUndefined()
    expect(validateInvocation(exe, ['a&b'], 'win32')).toBeUndefined()
    expect(validateInvocation(cmd, ['a&b'], 'linux')).toBeUndefined()

    expect(hasBatchMetacharacters(['a|b'])).toBe(true)
    expect(hasBatchMetacharacters(['a b'])).toBe(false)
  })

  test('quotes cmd.exe token separators (whitespace, comma, semicolon, equals) for .cmd shims', () => {
    const cmd = 'C:\\tools\\echo-args.cmd'
    const wrapped = buildSpawnArgs(cmd, ['plain', 'a b', 'a,b', 'c;d', 'k=v', ''], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32')
    expect(wrapped.verbatim).toBe(true)
    expect(wrapped.argv.slice(0, 4)).toEqual(['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c'])
    expect(wrapped.argv[4]).toBe('"C:\\tools\\echo-args.cmd plain "a b" "a,b" "c;d" "k=v" """')

    const direct = buildSpawnArgs('C:\\tools\\tool.exe', ['a,b'], {}, 'win32')
    expect(direct).toEqual({ argv: ['C:\\tools\\tool.exe', 'a,b'], verbatim: false })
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
    // Real clock is required: subprocess deadline and OS process-tree kill cannot use fake timers.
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

  test('runs a .cmd shim with spaces in both path and arguments on Windows', async () => {
    if (process.platform !== 'win32')
      return
    const directory = makeTempDirectory('ghc harness space ')
    const shim = path.join(directory, 'echo args.cmd')
    fs.writeFileSync(shim, '@echo off\r\necho arg1=[%~1] arg2=[%~2] arg3=[%~3] arg4=[%~4] arg5=[%~5]\r\n')

    const result = await runCommand([shim, 'hello world', 'second arg', 'a,b', 'c;d', 'k=v'], {
      cwd: directory,
      timeoutMs: 30_000,
    })
    expect(result.setupError).toBeUndefined()
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('arg1=[hello world] arg2=[second arg] arg3=[a,b] arg4=[c;d] arg5=[k=v]')
  })
})
