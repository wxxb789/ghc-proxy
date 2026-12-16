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
  listMscAccounts,
  MscAuthError,
  resetMscTokenCache,
  resolveMscAuthExe,
  setMscHelperRunner,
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
  resetMscTokenCache()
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
    files: Record<string, string> = {
      'msc-auth.exe': 'helper-binary-v1',
      'msalruntime.dll': 'msal-runtime-v1',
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
      version: '0.12.5',
    })

    expect(staged).not.toBe(exe)
    expect(staged.startsWith(cacheRoot)).toBe(true)
    expect(staged.length).toBeLessThan(exe.length)
    expect(staged).toContain('0.12.5-')
    expect(readFileSync(staged, 'utf8')).toBe('helper-binary-v1')
    expect(readFileSync(join(dirname(staged), 'msalruntime.dll'), 'utf8')).toBe('msal-runtime-v1')
    expect(existsSync(join(dirname(staged), 'README.txt'))).toBe(false)
  })

  test('reuses an intact staged cache hit without rewriting files', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-hit-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root)

    const first = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, version: '0.12.5' })
    const firstDllStat = statSync(join(dirname(first), 'msalruntime.dll'))

    const second = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, version: '0.12.5' })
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

    const first = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, version: '0.12.5' })
    const stagedDll = join(dirname(first), 'msalruntime.dll')

    // Case 1: missing companion DLL
    rmSync(stagedDll)
    expect(existsSync(stagedDll)).toBe(false)
    const afterMissing = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, version: '0.12.5' })
    expect(afterMissing).toBe(first)
    expect(readFileSync(stagedDll, 'utf8')).toBe('msal-runtime-v1')

    // Case 2: corrupted companion DLL (same length, different bytes)
    writeFileSync(stagedDll, 'CORRUPTED-BYTES')
    expect(readFileSync(stagedDll, 'utf8')).toBe('CORRUPTED-BYTES')
    const afterCorrupt = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, version: '0.12.5' })
    expect(afterCorrupt).toBe(first)
    expect(readFileSync(stagedDll, 'utf8')).toBe('msal-runtime-v1')
  })

  test('uses a distinct cache directory when payload bytes change', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-upgrade-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const exe = makeDeepHelperPayload(root)

    const v1 = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, version: '0.12.5' })
    writeFileSync(join(dirname(exe), 'msalruntime.dll'), 'msal-runtime-v2-upgraded')
    const v2 = ensureShortMscAuthExe(exe, { platform: 'win32', cacheRoot, version: '0.12.5' })

    expect(v2).not.toBe(v1)
    expect(readFileSync(join(dirname(v2), 'msalruntime.dll'), 'utf8')).toBe('msal-runtime-v2-upgraded')
  })

  test('does not stage on non-Windows platforms or when path is already short', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-noop-'))
    temporaryDirs.push(root)
    const cacheRoot = join(root, 'c')
    const deepExe = makeDeepHelperPayload(root)
    const shortExe = makeFile('short-helper')

    expect(ensureShortMscAuthExe(deepExe, { platform: 'linux', cacheRoot })).toBe(deepExe)
    expect(ensureShortMscAuthExe(shortExe, { platform: 'win32', cacheRoot, maxPathLength: 260 })).toBe(shortExe)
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
      maxPathLength: 10,
    })
    expect(result).toBe(shortExe)
    expect(existsSync(longerCacheRoot)).toBe(false)
  })

  test('prefers a shorter hoisted node_modules/ghc-proxy copy only when its payload matches', () => {
    const root = mkdtempSync(join(tmpdir(), 'msc-auth-hoisted-'))
    temporaryDirs.push(root)
    const deepExe = makeDeepHelperPayload(root)
    const hoistedDir = join(root, 'node_modules', 'ghc-proxy', 'dist', 'msc-auth')
    mkdirSync(hoistedDir, { recursive: true })
    const hoistedExe = join(hoistedDir, 'msc-auth.exe')

    // Different bytes -> must not switch to the hoisted copy
    writeFileSync(hoistedExe, 'different-version-binary')
    expect(findShorterHoistedPath(deepExe)).toBe(deepExe)

    // Matching exe without matching companion DLL -> must not switch
    writeFileSync(hoistedExe, 'helper-binary-v1')
    expect(findShorterHoistedPath(deepExe)).toBe(deepExe)

    // Matching exe and companion DLL -> returns the shorter hoisted path
    writeFileSync(join(hoistedDir, 'msalruntime.dll'), 'msal-runtime-v1')
    expect(findShorterHoistedPath(deepExe)).toBe(hoistedExe)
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
    writeFileSync(deepExe, 'helper-bytes')
    writeFileSync(join(deepDir, 'msalruntime.dll'), 'dll-bytes')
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

    try {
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
