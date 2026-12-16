import { Buffer } from 'node:buffer'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, test } from 'bun:test'

import { createTargetRuntime } from '~/accounts/target-runtime'
import { CopilotClient } from '~/clients'
import { createCopilotClient } from '~/clients/factory'
import { M365_MODELS } from '~/clients/m365-upstream'
import {
  ensureShortMscAuthExe,
  findShorterHoistedPath,
  getMscToken,
  isCompletePeBinary,
  isDotNetJitApphostBinary,
  listMscAccounts,
  MscAuthError,
  resetMscStagedHelperCache,
  resetMscTokenCache,
  resolveMscAuthExe,
  resolveMscAuthFromCandidates,
  setMscHelperRunner,
  setMscPayloadFileReader,
} from '~/clients/msc-auth'
import { getDashboardOverview } from '~/routes/dashboard/handler'

import { createAccountRuntime, getTargetAvailability, runWithAccountRuntime } from '~/state/account-runtime'

const temporaryDirs: Array<string> = []
const originalExe = process.env.GHC_MSC_AUTH_EXE
const THIRTY_MINUTES = 30 * 60 * 1000

function makeFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'msc-auth-test-'))
  temporaryDirs.push(dir)
  const file = join(dir, 'msc-auth.exe')
  writeFileSync(file, contents)
  chmodSync(file, 0o755)
  return file
}

/** Builds a minimal structurally complete PE32+ buffer with an optional marker payload in `.text`. */
function makeMinimalPeBuffer(
  marker?: string | Buffer,
  options: {
    totalSize?: number
    sectionRawOffset?: number
    sectionRawSize?: number
    certOffset?: number
    certSize?: number
  } = {},
): Buffer {
  const peOffset = 0x80
  const optHeaderSize = 0xF0
  const secStart = peOffset + 24 + optHeaderSize
  const markerBuf = typeof marker === 'string' ? Buffer.from(marker, 'utf8') : marker
  const sectionRawOffset = options.sectionRawOffset ?? 0x400
  const sectionRawSize = options.sectionRawSize ?? Math.max(0x200, markerBuf?.length ?? 0)
  const totalSize = options.totalSize ?? (sectionRawOffset + sectionRawSize)
  const buf = Buffer.alloc(totalSize)
  buf[0] = 0x4D
  buf[1] = 0x5A
  buf.writeUInt32LE(peOffset, 0x3C)
  buf.write('PE\0\0', peOffset, 'ascii')
  buf.writeUInt16LE(1, peOffset + 6)
  buf.writeUInt16LE(optHeaderSize, peOffset + 20)
  const optStart = peOffset + 24
  buf.writeUInt16LE(0x20B, optStart)
  buf.writeUInt32LE(16, optStart + 108)
  if (options.certOffset !== undefined && options.certSize !== undefined) {
    buf.writeUInt32LE(options.certOffset, optStart + 144)
    buf.writeUInt32LE(options.certSize, optStart + 148)
  }
  buf.write('.text', secStart, 'ascii')
  buf.writeUInt32LE(sectionRawSize, secStart + 16)
  buf.writeUInt32LE(sectionRawOffset, secStart + 20)
  if (markerBuf && sectionRawOffset + markerBuf.length <= buf.length) {
    markerBuf.copy(buf, sectionRawOffset)
  }
  return buf
}

function fakeRunner(stdout: string, code = 0, stderr = '') {
  return async () => ({ stdout, stderr, code })
}

function payload(expiresInMs = THIRTY_MINUTES, accessToken = 'token-value'): string {
  return JSON.stringify({
    access_token: accessToken,
    expires_on: new Date(Date.now() + expiresInMs).toISOString(),
    tenant: 'tenant-id',
  })
}

afterEach(() => {
  if (originalExe === undefined) {
    delete process.env.GHC_MSC_AUTH_EXE
  }
  else {
    process.env.GHC_MSC_AUTH_EXE = originalExe
  }
  setMscHelperRunner()
  setMscPayloadFileReader()
  resetMscTokenCache()
  resetMscStagedHelperCache()
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolveMscAuthExe', () => {
  test('prefers an explicit path over the environment override', () => {
    const explicit = makeFile('#!/bin/sh\nexit 0\n')
    process.env.GHC_MSC_AUTH_EXE = makeFile('#!/bin/sh\nexit 0\n')
    expect(resolveMscAuthExe(explicit)).toBe(explicit)
  })

  test('falls back to GHC_MSC_AUTH_EXE when no explicit path is given', () => {
    const fromEnv = makeFile('#!/bin/sh\nexit 0\n')
    process.env.GHC_MSC_AUTH_EXE = fromEnv
    expect(resolveMscAuthExe()).toBe(fromEnv)
  })
  test('does not silently replace a missing explicit helper with another account source', () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    expect(() => resolveMscAuthExe(`${makeFile('unused')}.missing`)).toThrow(MscAuthError)
  })

  test('preserves an explicit long path verbatim without staging', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-explicit-long-'))
    temporaryDirs.push(root)
    const deepDir = join(
      root,
      '.mise',
      'ghc-proxy@0.12.5_@sinclair+typebox@0.34.52_exact-mirror@0.2.9_21be36aa44b01559547a5fad2ff7180c',
      'node_modules',
      'ghc-proxy',
      'dist',
      'msc-auth',
    )
    mkdirSync(deepDir, { recursive: true })
    const exe = join(deepDir, 'msc-auth.exe')
    writeFileSync(exe, 'explicit-exe')
    writeFileSync(join(deepDir, 'msalruntime.dll'), 'explicit-dll')

    expect(resolveMscAuthExe(exe)).toBe(exe)
    process.env.GHC_MSC_AUTH_EXE = exe
    expect(resolveMscAuthExe()).toBe(exe)
  })
})

describe('ensureShortMscAuthExe', () => {
  function makeDeepHelperPayload(
    root: string,
    files: Record<string, string | Buffer> = {
      'msc-auth.exe': makeMinimalPeBuffer('helper-binary-v1'),
      'msalruntime.dll': makeMinimalPeBuffer('msal-runtime-v1'),
      'README.txt': 'ignored-non-binary',
    },
  ): string {
    const deepDir = join(
      root,
      'node_modules',
      '.mise',
      'ghc-proxy@0.12.5_@sinclair+typebox@0.34.52_exact-mirror@0.2.9_@sinclair+typebox@0.34.52_21be36aa44b01559547a5fad2ff7180c',
      'node_modules',
      'ghc-proxy',
      'dist',
      'msc-auth',
    )
    mkdirSync(deepDir, { recursive: true })
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(deepDir, name), content)
    }
    return join(deepDir, 'msc-auth.exe')
  }

  test('stages exe and companion dlls into a short version+hash cache dir on win32 when path exceeds threshold', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-stage-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root)
    expect(exe.length).toBeGreaterThan(180)

    const staged = ensureShortMscAuthExe(exe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [],
      version: '0.12.5',
    })

    expect(staged).not.toBe(exe)
    expect(staged.startsWith(cacheRoot)).toBe(true)
    expect(staged.length).toBeLessThan(exe.length)
    expect(staged).toContain('0.12.5-')
    expect(readFileSync(staged).includes(Buffer.from('helper-binary-v1'))).toBe(true)
    expect(readFileSync(join(dirname(staged), 'msalruntime.dll')).includes(Buffer.from('msal-runtime-v1'))).toBe(true)
    expect(existsSync(join(dirname(staged), 'README.txt'))).toBe(false)
  })

  test('preserves JIT runtimeconfig.json and deps.json payload files when staging', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-jit-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root, {
      'msc-auth.exe': makeMinimalPeBuffer('jit-apphost'),
      'msc-auth.dll': makeMinimalPeBuffer('jit-managed-assembly'),
      'msalruntime.dll': makeMinimalPeBuffer('msal-native'),
      'msc-auth.runtimeconfig.json': '{"runtimeOptions":{"tfm":"net10.0"}}',
      'msc-auth.deps.json': '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}',
      'msc-auth.exe.config': '<configuration/>',
      '.build-state.json': '{"sources":[]}',
      'README.txt': 'ignored',
    })

    const staged = ensureShortMscAuthExe(exe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [],
      version: '0.12.5',
    })
    const stagedDir = dirname(staged)

    expect(readFileSync(join(stagedDir, 'msc-auth.dll')).includes(Buffer.from('jit-managed-assembly'))).toBe(true)
    expect(readFileSync(join(stagedDir, 'msc-auth.runtimeconfig.json'), 'utf8')).toContain('net10.0')
    expect(readFileSync(join(stagedDir, 'msc-auth.deps.json'), 'utf8')).toContain('.NETCoreApp')
    expect(readFileSync(join(stagedDir, 'msc-auth.exe.config'), 'utf8')).toBe('<configuration/>')
    expect(existsSync(join(stagedDir, '.build-state.json'))).toBe(false)
    expect(existsSync(join(stagedDir, 'README.txt'))).toBe(false)
  })

  test('recursively stages companion payload subdirectories (e.g. runtimes/win-x64/native)', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-recursive-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root, {
      'msc-auth.exe': makeMinimalPeBuffer('jit-apphost'),
      'msc-auth.dll': makeMinimalPeBuffer('jit-managed-assembly'),
      'msc-auth.runtimeconfig.json': '{"runtimeOptions":{"tfm":"net10.0"}}',
      'msc-auth.deps.json': '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}',
    })
    const runtimeSubdir = join(dirname(exe), 'runtimes', 'win-x64', 'native')
    mkdirSync(runtimeSubdir, { recursive: true })
    writeFileSync(join(runtimeSubdir, 'msalruntime.dll'), makeMinimalPeBuffer('nested-msal-native'))
    writeFileSync(join(runtimeSubdir, 'notes.txt'), 'ignored-nested-text')

    const staged = ensureShortMscAuthExe(exe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [],
      version: '0.12.5',
    })
    const stagedNestedDll = join(dirname(staged), 'runtimes', 'win-x64', 'native', 'msalruntime.dll')

    expect(staged).not.toBe(exe)
    expect(readFileSync(stagedNestedDll).includes(Buffer.from('nested-msal-native'))).toBe(true)
    expect(existsSync(join(dirname(stagedNestedDll), 'notes.txt'))).toBe(false)
  })

  test('stages short paths residing under %TEMP% and retains verified staged copy if %TEMP% is cleaned', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-temp-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-dir')
    const cacheRoot = join(root, 'persistent-cache')
    const helperDir = join(fakeTemp, 'bunx-ghc-proxy')
    mkdirSync(helperDir, { recursive: true })
    const tempExe = join(helperDir, 'msc-auth.exe')
    writeFileSync(tempExe, makeMinimalPeBuffer('bunx-helper'))
    writeFileSync(join(helperDir, 'msalruntime.dll'), makeMinimalPeBuffer('bunx-dll'))
    expect(tempExe.length).toBeLessThan(180)

    const staged = ensureShortMscAuthExe(tempExe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    })

    expect(staged).not.toBe(tempExe)
    expect(staged.startsWith(cacheRoot)).toBe(true)
    expect(readFileSync(staged).includes(Buffer.from('bunx-helper'))).toBe(true)
    expect(readFileSync(join(dirname(staged), 'msalruntime.dll')).includes(Buffer.from('bunx-dll'))).toBe(true)

    // Simulate Windows SilentCleanup deleting the original %TEMP% directory.
    rmSync(fakeTemp, { recursive: true, force: true })
    expect(existsSync(tempExe)).toBe(false)

    const retained = ensureShortMscAuthExe(tempExe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    })
    expect(retained).toBe(staged)
    expect(readFileSync(retained).includes(Buffer.from('bunx-helper'))).toBe(true)
  })

  test('preserves intact retained staged helper when source %TEMP% suffers partial cleanup (msalruntime.dll deleted while msc-auth.exe remains)', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-partial-cleanup-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-dir')
    const cacheRoot = join(root, 'persistent-cache')
    const helperDir = join(fakeTemp, 'bunx-ghc-proxy')
    mkdirSync(helperDir, { recursive: true })
    const tempExe = join(helperDir, 'msc-auth.exe')
    const tempDll = join(helperDir, 'msalruntime.dll')
    writeFileSync(tempExe, makeMinimalPeBuffer('bunx-helper'))
    writeFileSync(tempDll, makeMinimalPeBuffer('bunx-dll'))

    const staged = ensureShortMscAuthExe(tempExe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    })
    expect(staged.startsWith(cacheRoot)).toBe(true)

    // Partial cleanup: msalruntime.dll disappears while msc-auth.exe remains on disk.
    rmSync(tempDll)
    expect(existsSync(tempExe)).toBe(true)
    expect(existsSync(tempDll)).toBe(false)

    const afterPartialCleanup = ensureShortMscAuthExe(tempExe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    })
    expect(afterPartialCleanup).toBe(staged)
    expect(readFileSync(afterPartialCleanup).includes(Buffer.from('bunx-helper'))).toBe(true)
    expect(readFileSync(join(dirname(afterPartialCleanup), 'msalruntime.dll')).includes(Buffer.from('bunx-dll'))).toBe(true)
  })

  test('verifies full payload in a temp staging directory and publishes an immutable generation dir on corrupt target without deleting existing dirs', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-atomic-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root)

    const staged = ensureShortMscAuthExe(exe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [],
      version: '0.12.5',
    })
    const stageDir = dirname(staged)

    // Corrupt the published dir by removing a required file and adding a marker
    rmSync(join(stageDir, 'msalruntime.dll'))
    writeFileSync(join(stageDir, 'stale-marker.txt'), 'corrupted-dir')

    const republished = ensureShortMscAuthExe(exe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [],
      version: '0.12.5',
    })
    const republishedDir = dirname(republished)

    expect(republished).not.toBe(staged)
    expect(republishedDir.startsWith(`${stageDir}-`)).toBe(true)
    expect(readFileSync(join(republishedDir, 'msalruntime.dll')).includes(Buffer.from('msal-runtime-v1'))).toBe(true)
    expect(existsSync(join(republishedDir, 'stale-marker.txt'))).toBe(false)
    // Original published directory is never moved or deleted underneath concurrent spawners
    expect(existsSync(stageDir)).toBe(true)

    // Subsequent calls reuse the healthy immutable generation dir instead of spawning duplicates
    resetMscStagedHelperCache()
    const reused = ensureShortMscAuthExe(exe, {
      platform: 'win32',
      cacheRoot,
      tempRoots: [],
      version: '0.12.5',
    })
    expect(reused).toBe(republished)
  })

  test('reuses an intact staged cache hit without rewriting files', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-hit-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root)

    const first = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, tempRoots: [], version: '0.12.5' })
    const firstDllStat = statSync(join(dirname(first), 'msalruntime.dll'))

    const second = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, tempRoots: [], version: '0.12.5' })
    const secondDllStat = statSync(join(dirname(second), 'msalruntime.dll'))

    expect(second).toBe(first)
    expect(secondDllStat.ino).toBe(firstDllStat.ino)
    expect(secondDllStat.mtimeMs).toBe(firstDllStat.mtimeMs)
  })

  test('recovers automatically when a staged DLL is deleted or corrupted', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-recover-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root)

    const first = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, tempRoots: [], version: '0.12.5' })
    const stagedDll = join(dirname(first), 'msalruntime.dll')

    // Case 1: missing companion DLL
    rmSync(stagedDll)
    expect(existsSync(stagedDll)).toBe(false)
    const afterMissing = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, tempRoots: [], version: '0.12.5' })
    expect(afterMissing).not.toBe(first)
    expect(readFileSync(join(dirname(afterMissing), 'msalruntime.dll')).includes(Buffer.from('msal-runtime-v1'))).toBe(true)

    // Case 2: corrupted companion DLL (same length, different bytes)
    const secondDll = join(dirname(afterMissing), 'msalruntime.dll')
    const corrupted = makeMinimalPeBuffer('CORRUPTED-BYTES')
    writeFileSync(secondDll, corrupted)
    expect(readFileSync(secondDll).includes(Buffer.from('CORRUPTED-BYTES'))).toBe(true)
    const afterCorrupt = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, tempRoots: [], version: '0.12.5' })
    expect(afterCorrupt).not.toBe(afterMissing)
    expect(readFileSync(join(dirname(afterCorrupt), 'msalruntime.dll')).includes(Buffer.from('msal-runtime-v1'))).toBe(true)
  })

  test('uses a distinct cache directory when payload bytes change', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-upgrade-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root)

    const v1 = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, tempRoots: [], version: '0.12.5' })
    writeFileSync(join(dirname(exe), 'msalruntime.dll'), makeMinimalPeBuffer('msal-runtime-v2-upgraded'))
    const v2 = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, tempRoots: [], version: '0.12.5' })

    expect(v2).not.toBe(v1)
    expect(readFileSync(join(dirname(v2), 'msalruntime.dll')).includes(Buffer.from('msal-runtime-v2-upgraded'))).toBe(true)
  })

  test('does not stage on non-Windows platforms or when path is already short', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-noop-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const deepExe = makeDeepHelperPayload(root)
    const shortExe = makeFile('short-helper')

    expect(ensureShortMscAuthExe(deepExe, { platform: 'linux', cacheRoot, tempRoots: [] })).toBe(deepExe)
    expect(ensureShortMscAuthExe(shortExe, { platform: 'win32', cacheRoot, tempRoots: [], maxPathLength: 260 })).toBe(shortExe)
    expect(existsSync(cacheRoot)).toBe(false)
  })

  test('does not stage when the cache destination would not be shorter than the source', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-longer-cache-'))
    temporaryDirs.push(root)
    const shortExe = makeFile('short-helper')
    const longerCacheRoot = join(root, 'very-long-cache-root-directory-that-is-longer-than-source-path')

    const result = ensureShortMscAuthExe(shortExe, {
      platform: 'win32',
      cacheRoot: longerCacheRoot,
      tempRoots: [],
      maxPathLength: 10,
    })
    expect(result).toBe(shortExe)
    expect(existsSync(longerCacheRoot)).toBe(false)
  })

  test('prefers a shorter hoisted node_modules/ghc-proxy copy only when its payload matches', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-hoisted-'))
    temporaryDirs.push(root)
    const exePe = makeMinimalPeBuffer('helper-binary-v1')
    const managedPe = makeMinimalPeBuffer('jit-managed-v1')
    const runtimePe = makeMinimalPeBuffer('msal-runtime-v1')
    const deepExe = makeDeepHelperPayload(root, {
      'msc-auth.exe': exePe,
      'msc-auth.dll': managedPe,
      'msalruntime.dll': runtimePe,
      'msc-auth.runtimeconfig.json': '{"runtimeOptions":{"tfm":"net10.0"}}',
      'msc-auth.deps.json': '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}',
    })
    const hoistedDir = join(root, 'node_modules', 'ghc-proxy', 'dist', 'msc-auth')
    mkdirSync(hoistedDir, { recursive: true })
    const hoistedExe = join(hoistedDir, 'msc-auth.exe')

    // Different bytes -> must not switch to the hoisted copy
    writeFileSync(hoistedExe, makeMinimalPeBuffer('different-version-binary'))
    expect(findShorterHoistedPath(deepExe)).toBe(deepExe)

    // Matching exe without matching companion payload files -> must not switch
    writeFileSync(hoistedExe, exePe)
    expect(findShorterHoistedPath(deepExe)).toBe(deepExe)

    // Matching exe + DLL without matching runtimeconfig -> must not switch
    writeFileSync(join(hoistedDir, 'msalruntime.dll'), runtimePe)
    expect(findShorterHoistedPath(deepExe)).toBe(deepExe)

    // Missing deps.json for JIT payload -> still must not switch
    writeFileSync(join(hoistedDir, 'msc-auth.runtimeconfig.json'), '{"runtimeOptions":{"tfm":"net10.0"}}')
    expect(findShorterHoistedPath(deepExe)).toBe(deepExe)

    // Missing managed msc-auth.dll for JIT payload -> still must not switch
    writeFileSync(join(hoistedDir, 'msc-auth.deps.json'), '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}')
    expect(findShorterHoistedPath(deepExe)).toBe(deepExe)

    // Full matching payload -> returns the shorter hoisted path
    writeFileSync(join(hoistedDir, 'msc-auth.dll'), managedPe)
    expect(findShorterHoistedPath(deepExe)).toBe(hoistedExe)
  })

  test('checks retained staged helper per candidate in strict precedence order before lower-precedence candidates', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-precedence-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-install')
    const cacheRoot = join(root, 'persistent-cache')
    const primaryDir = join(fakeTemp, 'module-dir', 'msc-auth')
    const fallbackDir = join(root, 'cwd', 'dist', 'msc-auth')
    mkdirSync(primaryDir, { recursive: true })
    mkdirSync(fallbackDir, { recursive: true })

    const primaryExe = join(primaryDir, 'msc-auth.exe')
    const primaryDll = join(primaryDir, 'msalruntime.dll')
    writeFileSync(primaryExe, makeMinimalPeBuffer('primary-exe'))
    writeFileSync(primaryDll, makeMinimalPeBuffer('primary-dll'))

    const fallbackExe = join(fallbackDir, 'msc-auth.exe')
    writeFileSync(fallbackExe, makeMinimalPeBuffer('fallback-cwd-exe'))
    writeFileSync(join(fallbackDir, 'msalruntime.dll'), makeMinimalPeBuffer('fallback-cwd-dll'))

    const candidates = [primaryExe, fallbackExe]
    const stageOpts = {
      platform: 'win32' as const,
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    }

    const initial = resolveMscAuthFromCandidates(candidates, stageOpts)
    expect(initial.startsWith(cacheRoot)).toBe(true)
    expect(readFileSync(initial).includes(Buffer.from('primary-exe'))).toBe(true)

    // Even after the primary %TEMP% source is completely removed while the
    // lower-precedence cwd fallback still exists, the retained staged primary
    // helper wins over the lower-precedence candidate.
    rmSync(primaryDir, { recursive: true, force: true })
    expect(existsSync(primaryExe)).toBe(false)
    expect(existsSync(fallbackExe)).toBe(true)

    const afterCleanup = resolveMscAuthFromCandidates(candidates, stageOpts)
    expect(afterCleanup).toBe(initial)
    expect(readFileSync(afterCleanup).includes(Buffer.from('primary-exe'))).toBe(true)
  })

  test('preserves intact retained staged cache if a source file disappears mid-scan (ENOENT during stat/read)', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-midscan-enoent-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-install')
    const cacheRoot = join(root, 'persistent-cache')
    const primaryDir = join(fakeTemp, 'module-dir', 'msc-auth')
    mkdirSync(primaryDir, { recursive: true })
    const primaryExe = join(primaryDir, 'msc-auth.exe')
    writeFileSync(primaryExe, makeMinimalPeBuffer('primary-exe'))
    writeFileSync(join(primaryDir, 'msalruntime.dll'), makeMinimalPeBuffer('primary-dll'))

    const stageOpts = {
      platform: 'win32' as const,
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    }

    const initial = resolveMscAuthFromCandidates([primaryExe], stageOpts)
    expect(initial.startsWith(cacheRoot)).toBe(true)

    // Simulate concurrent deletion raising ENOENT between directory enumeration
    // and stat/read of the source payload file.
    setMscPayloadFileReader(() => {
      const err = Object.assign(new Error('ENOENT: file vanished mid-scan'), { code: 'ENOENT' })
      throw err
    })

    const recovered = resolveMscAuthFromCandidates([primaryExe], stageOpts)
    expect(recovered).toBe(initial)
    expect(readFileSync(recovered).includes(Buffer.from('primary-exe'))).toBe(true)
  })

  test('does not let a JIT source missing runtimeconfig.json or deps.json replace an intact retained staged cache', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-jit-incomplete-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-jit')
    const cacheRoot = join(root, 'persistent-cache')
    const jitDir = join(fakeTemp, 'jit-bin')
    mkdirSync(jitDir, { recursive: true })
    const jitExe = join(jitDir, 'msc-auth.exe')
    writeFileSync(jitExe, makeMinimalPeBuffer('jit-apphost-v1'))
    writeFileSync(join(jitDir, 'msc-auth.dll'), makeMinimalPeBuffer('jit-managed-v1'))
    writeFileSync(join(jitDir, 'msalruntime.dll'), makeMinimalPeBuffer('msal-native-v1'))
    writeFileSync(join(jitDir, 'msc-auth.runtimeconfig.json'), '{"runtimeOptions":{"tfm":"net10.0"}}')
    writeFileSync(join(jitDir, 'msc-auth.deps.json'), '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}')

    const stageOpts = {
      platform: 'win32' as const,
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    }

    const initial = ensureShortMscAuthExe(jitExe, stageOpts)
    expect(initial.startsWith(cacheRoot)).toBe(true)
    expect(readFileSync(join(dirname(initial), 'msc-auth.runtimeconfig.json'), 'utf8')).toContain('net10.0')

    // Even if msc-auth.dll is updated, dropping runtimeconfig.json leaves an
    // unrunnable JIT payload that must not replace the intact retained cache.
    writeFileSync(join(jitDir, 'msc-auth.dll'), makeMinimalPeBuffer('jit-managed-v2-partial'))
    rmSync(join(jitDir, 'msc-auth.runtimeconfig.json'))
    expect(ensureShortMscAuthExe(jitExe, stageOpts)).toBe(initial)

    // Restoring runtimeconfig.json while removing deps.json also keeps the intact cache.
    writeFileSync(join(jitDir, 'msc-auth.runtimeconfig.json'), '{"runtimeOptions":{"tfm":"net10.0"}}')
    rmSync(join(jitDir, 'msc-auth.deps.json'))
    expect(ensureShortMscAuthExe(jitExe, stageOpts)).toBe(initial)
    expect(readFileSync(join(dirname(initial), 'msc-auth.dll')).includes(Buffer.from('jit-managed-v1'))).toBe(true)
  })

  test('rejects a JIT payload missing managed msc-auth.dll even when runtimeconfig.json and deps.json exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-jit-missing-managed-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-jit')
    const cacheRoot = join(root, 'persistent-cache')
    const jitDir = join(fakeTemp, 'jit-bin')
    mkdirSync(jitDir, { recursive: true })
    const jitExe = join(jitDir, 'msc-auth.exe')
    writeFileSync(jitExe, makeMinimalPeBuffer('jit-apphost-v1'))
    writeFileSync(join(jitDir, 'msc-auth.dll'), makeMinimalPeBuffer('jit-managed-v1'))
    writeFileSync(join(jitDir, 'msalruntime.dll'), makeMinimalPeBuffer('msal-native-v1'))
    writeFileSync(join(jitDir, 'msc-auth.runtimeconfig.json'), '{"runtimeOptions":{"tfm":"net10.0"}}')
    writeFileSync(join(jitDir, 'msc-auth.deps.json'), '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}')

    const stageOpts = {
      platform: 'win32' as const,
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    }

    const initial = ensureShortMscAuthExe(jitExe, stageOpts)
    expect(initial.startsWith(cacheRoot)).toBe(true)

    // Remove managed msc-auth.dll while keeping runtimeconfig.json + deps.json (and even bumping exe)
    rmSync(join(jitDir, 'msc-auth.dll'))
    writeFileSync(jitExe, makeMinimalPeBuffer('jit-apphost-v2-incomplete'))
    expect(ensureShortMscAuthExe(jitExe, stageOpts)).toBe(initial)
    expect(readFileSync(join(dirname(initial), 'msc-auth.dll')).includes(Buffer.from('jit-managed-v1'))).toBe(true)
  })

  test('preserves retained JIT cache when all JIT companions are deleted from the same apphost EXE', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-jit-all-companions-deleted-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-jit')
    const cacheRoot = join(root, 'persistent-cache')
    const jitDir = join(fakeTemp, 'jit-bin')
    mkdirSync(jitDir, { recursive: true })
    const jitExe = join(jitDir, 'msc-auth.exe')
    writeFileSync(jitExe, makeMinimalPeBuffer('jit-apphost-v1'))
    writeFileSync(join(jitDir, 'msc-auth.dll'), makeMinimalPeBuffer('jit-managed-v1'))
    writeFileSync(join(jitDir, 'msalruntime.dll'), makeMinimalPeBuffer('msal-native-v1'))
    writeFileSync(join(jitDir, 'msc-auth.runtimeconfig.json'), '{"runtimeOptions":{"tfm":"net10.0"}}')
    writeFileSync(join(jitDir, 'msc-auth.deps.json'), '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}')

    const stageOpts = {
      platform: 'win32' as const,
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    }

    const initial = ensureShortMscAuthExe(jitExe, stageOpts)
    expect(initial.startsWith(cacheRoot)).toBe(true)

    // Delete all 3 JIT companions while the same JIT apphost EXE remains
    rmSync(join(jitDir, 'msc-auth.dll'))
    rmSync(join(jitDir, 'msc-auth.runtimeconfig.json'))
    rmSync(join(jitDir, 'msc-auth.deps.json'))
    expect(ensureShortMscAuthExe(jitExe, stageOpts)).toBe(initial)
    expect(readFileSync(join(dirname(initial), 'msc-auth.dll')).includes(Buffer.from('jit-managed-v1'))).toBe(true)
  })

  test('allows replacing a retained JIT payload with a new 2-file NativeAOT payload at the same path', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-jit-to-aot-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-upgrade')
    const cacheRoot = join(root, 'persistent-cache')
    const helperDir = join(fakeTemp, 'helper-bin')
    mkdirSync(helperDir, { recursive: true })
    const helperExe = join(helperDir, 'msc-auth.exe')
    writeFileSync(helperExe, makeMinimalPeBuffer('jit-apphost-v1'))
    writeFileSync(join(helperDir, 'msc-auth.dll'), makeMinimalPeBuffer('jit-managed-v1'))
    writeFileSync(join(helperDir, 'msalruntime.dll'), makeMinimalPeBuffer('msal-native-v1'))
    writeFileSync(join(helperDir, 'msc-auth.runtimeconfig.json'), '{"runtimeOptions":{"tfm":"net10.0"}}')
    writeFileSync(join(helperDir, 'msc-auth.deps.json'), '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}')

    const stageOpts = {
      platform: 'win32' as const,
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    }

    const jitStaged = ensureShortMscAuthExe(helperExe, stageOpts)
    expect(jitStaged.startsWith(cacheRoot)).toBe(true)
    expect(readFileSync(jitStaged).includes(Buffer.from('jit-apphost-v1'))).toBe(true)

    // Replace with a 2-file NativeAOT build (new msc-auth.exe + msalruntime.dll, no JIT companions)
    rmSync(join(helperDir, 'msc-auth.dll'))
    rmSync(join(helperDir, 'msc-auth.runtimeconfig.json'))
    rmSync(join(helperDir, 'msc-auth.deps.json'))
    writeFileSync(helperExe, makeMinimalPeBuffer('native-aot-exe-v2'))
    writeFileSync(join(helperDir, 'msalruntime.dll'), makeMinimalPeBuffer('msal-native-v1'))

    const aotStaged = ensureShortMscAuthExe(helperExe, stageOpts)
    expect(aotStaged).not.toBe(jitStaged)
    expect(aotStaged.startsWith(cacheRoot)).toBe(true)
    expect(readFileSync(aotStaged).includes(Buffer.from('native-aot-exe-v2'))).toBe(true)
    expect(readFileSync(join(dirname(aotStaged), 'msalruntime.dll')).includes(Buffer.from('msal-native-v1'))).toBe(true)
    expect(existsSync(join(dirname(aotStaged), 'msc-auth.dll'))).toBe(false)
  })

  test('rejects an in-place JIT upgrade scanned mid-copy when a new apphost EXE arrives before its 3 JIT companions', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-jit-midcopy-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-upgrade')
    const cacheRoot = join(root, 'persistent-cache')
    const helperDir = join(fakeTemp, 'helper-bin')
    mkdirSync(helperDir, { recursive: true })
    const helperExe = join(helperDir, 'msc-auth.exe')

    // Initial intact JIT build (apphost embeds UTF-16LE hostfxr.dll + UTF-8 msc-auth.dll\0)
    writeFileSync(helperExe, makeMinimalPeBuffer(Buffer.concat([Buffer.from('jit-apphost-v1|'), Buffer.from('hostfxr.dll', 'utf16le')])))
    writeFileSync(join(helperDir, 'msc-auth.dll'), makeMinimalPeBuffer('jit-managed-v1'))
    writeFileSync(join(helperDir, 'msalruntime.dll'), makeMinimalPeBuffer('msal-native-v1'))
    writeFileSync(join(helperDir, 'msc-auth.runtimeconfig.json'), '{"runtimeOptions":{"tfm":"net10.0"}}')
    writeFileSync(join(helperDir, 'msc-auth.deps.json'), '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}')

    const stageOpts = {
      platform: 'win32' as const,
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    }

    const jitStaged = ensureShortMscAuthExe(helperExe, stageOpts)
    expect(jitStaged.startsWith(cacheRoot)).toBe(true)
    expect(isDotNetJitApphostBinary(helperExe)).toBe(true)

    // Mid-copy JIT upgrade: new apphost EXE (different SHA, contains apphost marker)
    // + msalruntime.dll are on disk, but none of the 3 JIT companions have been copied yet.
    rmSync(join(helperDir, 'msc-auth.dll'))
    rmSync(join(helperDir, 'msc-auth.runtimeconfig.json'))
    rmSync(join(helperDir, 'msc-auth.deps.json'))
    writeFileSync(helperExe, makeMinimalPeBuffer(Buffer.concat([Buffer.from('jit-apphost-v2|'), Buffer.from('msc-auth.dll\0', 'utf8')])))
    expect(isDotNetJitApphostBinary(helperExe)).toBe(true)

    // Must NOT treat the incomplete JIT apphost as a 2-file NativeAOT payload; keep retained JIT cache.
    expect(ensureShortMscAuthExe(helperExe, stageOpts)).toBe(jitStaged)
    expect(readFileSync(join(dirname(jitStaged), 'msc-auth.dll')).includes(Buffer.from('jit-managed-v1'))).toBe(true)

    // Once a genuine NativeAOT EXE (no apphost markers) replaces it, upgrade proceeds cleanly.
    writeFileSync(helperExe, makeMinimalPeBuffer('native-aot-v2-no-apphost-markers'))
    expect(isDotNetJitApphostBinary(helperExe)).toBe(false)
    const aotStaged = ensureShortMscAuthExe(helperExe, stageOpts)
    expect(aotStaged).not.toBe(jitStaged)
    expect(readFileSync(aotStaged).includes(Buffer.from('native-aot-v2-no-apphost-markers'))).toBe(true)
    expect(existsSync(join(dirname(aotStaged), 'msc-auth.dll'))).toBe(false)
  })

  test('rejects 0-byte, 1-byte ("M"), and truncated Windows PE binaries (EXE or DLL) and preserves the intact retained cache', () => {
    const validPe = makeMinimalPeBuffer(undefined, { totalSize: 0x600, sectionRawOffset: 0x400, sectionRawSize: 0x200 })
    const truncatedSectionPe = makeMinimalPeBuffer(undefined, { totalSize: 0x500, sectionRawOffset: 0x400, sectionRawSize: 0x200 })
    const truncatedCertPe = makeMinimalPeBuffer(undefined, {
      totalSize: 0x600,
      sectionRawOffset: 0x400,
      sectionRawSize: 0x200,
      certOffset: 0x600,
      certSize: 0x100,
    })

    expect(isCompletePeBinary(validPe)).toBe(true)
    expect(isCompletePeBinary(Buffer.alloc(0))).toBe(false)
    expect(isCompletePeBinary(Buffer.from('M'))).toBe(false)
    expect(isCompletePeBinary(truncatedSectionPe)).toBe(false)
    expect(isCompletePeBinary(truncatedCertPe)).toBe(false)

    const root = mkdtempSync(join(tmpdir(), 'msc-auth-truncated-pe-'))
    temporaryDirs.push(root)
    const fakeTemp = join(root, 'temp-upgrade')
    const cacheRoot = join(root, 'persistent-cache')
    const helperDir = join(fakeTemp, 'helper-bin')
    mkdirSync(helperDir, { recursive: true })
    const helperExe = join(helperDir, 'msc-auth.exe')

    // Start with an intact retained JIT build.
    writeFileSync(helperExe, makeMinimalPeBuffer(Buffer.concat([Buffer.from('jit-apphost-v1|'), Buffer.from('hostfxr.dll', 'utf16le')])))
    writeFileSync(join(helperDir, 'msc-auth.dll'), makeMinimalPeBuffer('jit-managed-v1'))
    writeFileSync(join(helperDir, 'msalruntime.dll'), validPe)
    writeFileSync(join(helperDir, 'msc-auth.runtimeconfig.json'), '{"runtimeOptions":{"tfm":"net10.0"}}')
    writeFileSync(join(helperDir, 'msc-auth.deps.json'), '{"runtimeTarget":{"name":".NETCoreApp,Version=v10.0"}}')

    const stageOpts = {
      platform: 'win32' as const,
      cacheRoot,
      tempRoots: [fakeTemp],
      maxPathLength: 260,
      version: '0.12.5',
    }

    const initial = ensureShortMscAuthExe(helperExe, stageOpts)
    expect(initial.startsWith(cacheRoot)).toBe(true)

    // Simulate mid-copy truncated PE EXE (no JIT markers in prefix, JIT companions absent):
    // must be rejected as truncated PE rather than replacing retained cache as NativeAOT.
    rmSync(join(helperDir, 'msc-auth.dll'))
    rmSync(join(helperDir, 'msc-auth.runtimeconfig.json'))
    rmSync(join(helperDir, 'msc-auth.deps.json'))

    // 0-byte EXE
    writeFileSync(helperExe, Buffer.alloc(0))
    expect(ensureShortMscAuthExe(helperExe, stageOpts)).toBe(initial)

    // 1-byte ("M") EXE
    writeFileSync(helperExe, Buffer.from('M'))
    expect(ensureShortMscAuthExe(helperExe, stageOpts)).toBe(initial)

    // Truncated section PE EXE
    writeFileSync(helperExe, truncatedSectionPe)
    expect(isDotNetJitApphostBinary(helperExe)).toBe(false)
    expect(ensureShortMscAuthExe(helperExe, stageOpts)).toBe(initial)
    expect(readFileSync(join(dirname(initial), 'msc-auth.dll')).includes(Buffer.from('jit-managed-v1'))).toBe(true)

    // Valid EXE + 0-byte, 1-byte ("M"), or truncated Authenticode certificate table in msalruntime.dll: also rejected.
    writeFileSync(helperExe, validPe)
    writeFileSync(join(helperDir, 'msalruntime.dll'), Buffer.alloc(0))
    expect(ensureShortMscAuthExe(helperExe, stageOpts)).toBe(initial)
    writeFileSync(join(helperDir, 'msalruntime.dll'), Buffer.from('M'))
    expect(ensureShortMscAuthExe(helperExe, stageOpts)).toBe(initial)
    writeFileSync(join(helperDir, 'msalruntime.dll'), truncatedCertPe)
    expect(ensureShortMscAuthExe(helperExe, stageOpts)).toBe(initial)

    // Once both PE binaries are complete, upgrade succeeds cleanly.
    writeFileSync(join(helperDir, 'msalruntime.dll'), validPe)
    const upgraded = ensureShortMscAuthExe(helperExe, stageOpts)
    expect(upgraded).not.toBe(initial)
    expect(readFileSync(upgraded).equals(validPe)).toBe(true)
  })
})

describe('getMscToken', () => {
  test('parses the helper payload', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    setMscHelperRunner(fakeRunner(payload()))

    const token = await getMscToken()
    expect(token.accessToken).toBe('token-value')
    expect(token.tenant).toBe('tenant-id')
    expect(token.expiresOn.getTime()).toBeGreaterThan(Date.now())
  })

  test('surfaces the helper exit code and diagnostics', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    setMscHelperRunner(
      fakeRunner('', 2, '[msc-auth] no account matched\n[msal:Error] noise'),
    )

    const failure = await getMscToken().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(MscAuthError)
    expect((failure as MscAuthError).code).toBe(2)
    expect((failure as MscAuthError).message).toContain('no account matched')
  })

  test('rejects unusable output', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    setMscHelperRunner(fakeRunner('not json'))

    await expect(getMscToken()).rejects.toThrow(MscAuthError)
  })

  test('reuses the cached token until it nears expiry', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    let calls = 0
    setMscHelperRunner(async () => {
      calls += 1
      return { stdout: payload(), stderr: '', code: 0 }
    })

    const first = await getMscToken()
    const second = await getMscToken()

    expect(second.accessToken).toBe(first.accessToken)
    expect(calls).toBe(1)
  })

  test('re-acquires when the cached token is inside the refresh window', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    let calls = 0
    setMscHelperRunner(async () => {
      calls += 1
      return { stdout: payload(60_000, `token-${calls}`), stderr: '', code: 0 }
    })

    const first = await getMscToken()
    const second = await getMscToken()

    expect(first.accessToken).toBe('token-1')
    expect(second.accessToken).toBe('token-2')
  })

  test('shares one acquisition between concurrent callers', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    let calls = 0
    setMscHelperRunner(async () => {
      calls += 1
      return { stdout: payload(), stderr: '', code: 0 }
    })

    await Promise.all([getMscToken(), getMscToken(), getMscToken()])
    expect(calls).toBe(1)
  })

  test('keeps tokens for different credential identities apart', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    let calls = 0
    setMscHelperRunner(async (_exe, args) => {
      calls += 1
      const index = args.indexOf('--account')
      const account = index >= 0 ? args[index + 1] : 'default'
      return { stdout: payload(THIRTY_MINUTES, `token-${account}`), stderr: '', code: 0 }
    })

    const first = await getMscToken({ account: 'account-a' })
    const second = await getMscToken({ account: 'account-b' })
    const again = await getMscToken({ account: 'account-a' })

    expect(second.accessToken).toBe('token-account-b')
    expect(again).toBe(first)
    expect(calls).toBe(2)
  })
})

test('a forbidden catalog refresh keeps a cached M365 target unavailable', async () => {
  const exe = makeFile('unused')
  setMscHelperRunner(fakeRunner(payload()))
  const runtime = createTargetRuntime('m365', 'm365', { auth: { mscAuthExe: exe } })
  runtime.models.cacheModels(M365_MODELS)
  const client = new CopilotClient(runtime.auth, {
    upstream: 'm365',
    accountType: 'individual',
  }, {
    runtime,
    fetch: Object.assign(
      async () => Response.json({ error: { message: 'Gateway access denied' } }, { status: 403 }),
      { preconnect: fetch.preconnect },
    ),
  })

  await expect(client.getModels()).rejects.toMatchObject({ status: 403 })
  expect(getTargetAvailability(runtime)).toMatchObject({ status: 'unavailable' })
  expect(await runWithAccountRuntime(runtime, () => getDashboardOverview())).toMatchObject({ status: 'degraded' })
})

test('an M365 client records availability on the target it was built for', async () => {
  const exe = makeFile('unused')
  setMscHelperRunner(fakeRunner('', 3, '[msc-auth] broker unavailable'))
  const target = createTargetRuntime('m365', 'm365', { auth: { mscAuthExe: exe } })
  const ambient = createAccountRuntime('default')
  const client = runWithAccountRuntime(target, () => createCopilotClient())

  await expect(runWithAccountRuntime(ambient, () => client.createMessages({
    model: 'claude-opus-5.5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hello' }],
  }))).rejects.toMatchObject({ status: 503 })

  expect(getTargetAvailability(target)).toMatchObject({ status: 'unavailable' })
  expect(target.auth.copilotTokenLastRefreshSucceeded).toBe(false)
  expect(getTargetAvailability(ambient)).toBeUndefined()
})

test('an M365 client cannot be built without the target it serves', () => {
  expect(() => new CopilotClient(
    { copilotToken: 'token-value' },
    { upstream: 'm365', accountType: 'individual' },
  )).toThrow('An M365 client requires its route target runtime')
})

describe('listMscAccounts', () => {
  test('parses the tab-separated account listing', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    setMscHelperRunner(fakeRunner(
      'user@example.com\tuid.utid\tlogin.microsoftonline.com\n'
      + 'other@example.com\tuid2.utid2\tlogin.microsoftonline.com\n',
    ))

    expect(await listMscAccounts()).toEqual([
      { upn: 'user@example.com', homeAccountId: 'uid.utid', environment: 'login.microsoftonline.com' },
      { upn: 'other@example.com', homeAccountId: 'uid2.utid2', environment: 'login.microsoftonline.com' },
    ])
  })

  test('preserves broker IDs when an account has no published UPN', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    setMscHelperRunner(fakeRunner(
      '\tuid.utid\tlogin.microsoftonline.com\r\n'
      + 'user@example.com\tuid2.utid2\tlogin.microsoftonline.com\r\n',
    ))

    expect(await listMscAccounts()).toEqual([
      { upn: '', homeAccountId: 'uid.utid', environment: 'login.microsoftonline.com' },
      { upn: 'user@example.com', homeAccountId: 'uid2.utid2', environment: 'login.microsoftonline.com' },
    ])
  })

  test('surfaces a helper failure', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile('unused')
    setMscHelperRunner(fakeRunner('', 3, '[msc-auth] broker unavailable'))

    await expect(listMscAccounts()).rejects.toThrow(MscAuthError)
  })

  test.if(process.platform === 'win32')('retries from a short staged path after a Windows MAX_PATH DLL load error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-retry-long-'))
    temporaryDirs.push(root)
    const prevLocalAppData = process.env.LOCALAPPDATA
    const fakeLocalAppData = join(root, 'la')
    try {
      process.env.LOCALAPPDATA = fakeLocalAppData
      const deepDir = join(
        root,
        'node_modules',
        '.mise',
        'ghc-proxy@0.12.5_@sinclair+typebox@0.34.52_exact-mirror@0.2.9_21be36aa44b01559547a5fad2ff7180c',
        'node_modules',
        'ghc-proxy',
        'dist',
        'msc-auth',
      )
      mkdirSync(deepDir, { recursive: true })
      const deepExe = join(deepDir, 'msc-auth.exe')
      writeFileSync(deepExe, makeMinimalPeBuffer('helper-bytes'))
      writeFileSync(join(deepDir, 'msalruntime.dll'), makeMinimalPeBuffer('dll-bytes'))
      process.env.GHC_MSC_AUTH_EXE = deepExe

      const seenExes: Array<string> = []
      setMscHelperRunner(async (exe) => {
        seenExes.push(exe)
        if (seenExes.length === 1) {
          return {
            stdout: '',
            stderr: '[msc-auth] GetAccountsAsync failed: wam_runtime_init_failed: Unable to load DLL \'msalruntime\' or one of its dependencies: The filename or extension is too long.',
            code: 3,
          }
        }
        return {
          stdout: 'user@example.com\tuid.utid\tlogin.microsoftonline.com\n',
          stderr: '',
          code: 0,
        }
      })

      const accounts = await listMscAccounts()
      expect(accounts).toEqual([
        { upn: 'user@example.com', homeAccountId: 'uid.utid', environment: 'login.microsoftonline.com' },
      ])
      expect(seenExes).toHaveLength(2)
      expect(seenExes[0]).toBe(deepExe)
      expect(seenExes[1]).not.toBe(deepExe)
      expect(seenExes[1]!.startsWith(fakeLocalAppData)).toBe(true)
      expect(seenExes[1]!.length).toBeLessThan(deepExe.length)
      expect(existsSync(join(dirname(seenExes[1]!), 'msalruntime.dll'))).toBe(true)

      // Partial cleanup on an override path: msalruntime.dll disappears while
      // msc-auth.exe remains — resolveMscAuthExe must return the intact
      // retained staged helper instead of the broken override.
      rmSync(join(deepDir, 'msalruntime.dll'))
      expect(existsSync(deepExe)).toBe(true)
      expect(resolveMscAuthExe()).toBe(seenExes[1]!)
      expect(resolveMscAuthExe(deepExe)).toBe(seenExes[1]!)

      // Even if the original long path is removed (e.g. %TEMP% cleanup),
      // the retained staged path continues serving subsequent calls.
      rmSync(deepDir, { recursive: true, force: true })
      expect(resolveMscAuthExe()).toBe(seenExes[1]!)
    }
    finally {
      if (prevLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA
      }
      else {
        process.env.LOCALAPPDATA = prevLocalAppData
      }
    }
  })
})

// Exercises the real execFile path through a shell script, which Windows cannot
// run directly; the spawn failure itself is covered by the injected-runner cases.
describe.skipIf(process.platform === 'win32')('getMscToken via execFile', () => {
  test('spawns the helper and parses its stdout', async () => {
    process.env.GHC_MSC_AUTH_EXE = makeFile(
      `#!/bin/sh\nprintf '%s\\n' '${payload()}'\n`,
    )

    const token = await getMscToken()
    expect(token.accessToken).toBe('token-value')
  })
})
