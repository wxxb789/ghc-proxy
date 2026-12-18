import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { describe, expect, test } from 'bun:test'

import { createTargetRuntime } from '~/accounts/target-runtime'
import { CopilotClient } from '~/clients'
import { createCopilotClient } from '~/clients/factory'
import { M365_MODELS } from '~/clients/m365-upstream'
import {
  getMscToken,
  listMscAccounts,
  MscAuthError,
  resolveMscAuthExe,
  setMscHelperRunner,
} from '~/clients/msc-auth'
import { getDashboardOverview } from '~/routes/dashboard/handler'

import { createAccountRuntime, getTargetAvailability, runWithAccountRuntime } from '~/state/account-runtime'
import {
  fakeRunner,
  makeMinimalPeBuffer,
  payload,
  THIRTY_MINUTES,
  useMscAuthTestHarness,
} from './helpers/msc-auth'

const { makeTempDir, makeFile } = useMscAuthTestHarness()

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
    const root = makeTempDir('msc-auth-retry-long-')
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
