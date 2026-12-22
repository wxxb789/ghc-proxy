import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'bun:test'

import {
  buildCompileArgs,
  formatSha256Line,
  resolveAotBuildMetadata,
  resolveWindowsArch,
  toWindowsFileVersion,
} from '../scripts/build-aot'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
const INSTALL_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'install.ps1')

describe('Windows AOT build helpers', () => {
  test('toWindowsFileVersion formats semver and prerelease versions to 4-part Windows PE version', () => {
    expect(toWindowsFileVersion('0.13.4')).toBe('0.13.4.0')
    expect(toWindowsFileVersion('1.2.3-rc.1')).toBe('1.2.3.0')
    expect(toWindowsFileVersion('2.4.6+build.9')).toBe('2.4.6.0')
    expect(toWindowsFileVersion('1.2.3.4')).toBe('1.2.3.4')
  })

  test('toWindowsFileVersion rejects malformed versions', () => {
    expect(() => toWindowsFileVersion('0.13')).toThrow()
    expect(() => toWindowsFileVersion('not-a-version')).toThrow()
    expect(() => toWindowsFileVersion('70000.0.0')).toThrow()
  })

  test('resolveWindowsArch accepts x64/arm64 and rejects unsupported architectures', () => {
    expect(resolveWindowsArch('x64')).toBe('x64')
    expect(resolveWindowsArch('arm64')).toBe('arm64')
    expect(() => resolveWindowsArch('ia32')).toThrow()
  })

  test('resolveAotBuildMetadata builds consistent asset and checksum names', () => {
    const meta = resolveAotBuildMetadata('0.13.5', 'x64')
    expect(meta).toEqual({
      version: '0.13.5',
      windowsVersion: '0.13.5.0',
      arch: 'x64',
      assetName: 'ghc-proxy-windows-x64.exe',
      checksumName: 'ghc-proxy-windows-x64.exe.sha256',
    })
  })

  test('formatSha256Line formats standard sha256sum output', () => {
    const digest = 'ABCDEF0123456789'.repeat(4)
    expect(formatSha256Line(digest, 'ghc-proxy-windows-x64.exe')).toBe(
      `${digest.toLowerCase()}  ghc-proxy-windows-x64.exe\n`,
    )
  })

  test('buildCompileArgs passes production, AOT version/mode defines, and Windows metadata', () => {
    const meta = resolveAotBuildMetadata('0.13.5', 'x64')
    const args = buildCompileArgs({
      entrypoint: 'src/main.ts',
      outfile: 'dist/aot/ghc-proxy-windows-x64.exe',
      metadata: meta,
    })
    expect(args).toContain('compile')
    expect(args).toContain('--production')
    expect(args).toContain('__GHC_PROXY_VERSION__="0.13.5"')
    expect(args).toContain('__GHC_PROXY_BUILD_MODE__="aot"')
    expect(args).toContain('--windows-version')
    expect(args).toContain('0.13.5.0')
    expect(args.at(-1)).toBe('src/main.ts')
  })
})

async function runProcess(command: string[]): Promise<{ exitCode: number, stdout: string, stderr: string }> {
  const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

describe('Windows PowerShell 1-line installer (scripts/install.ps1)', () => {
  const isWindows = process.platform === 'win32'
  const pwsh = isWindows ? (Bun.which('pwsh') ?? Bun.which('powershell')) : null

  test.if(isWindows && pwsh !== null)('downloads, verifies SHA-256, installs, and rejects mismatched checksums', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-ps-installer-test-'))
    const payload = new Uint8Array([0x4D, 0x5A, 0x90, 0x00, 0x47, 0x48, 0x43])
    const goodHash = createHash('sha256').update(payload).digest('hex')
    const badHash = '0'.repeat(64)
    const assetName = 'ghc-proxy-windows-x64.exe'
    let serveBadChecksum = false

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const pathname = new URL(req.url).pathname
        if (pathname === `/${assetName}`)
          return new Response(payload, { headers: { 'content-type': 'application/octet-stream' } })
        if (pathname === `/${assetName}.sha256`) {
          const digest = serveBadChecksum ? badHash : goodHash
          return new Response(formatSha256Line(digest, assetName), {
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    try {
      const installDir = path.join(tempDir, 'bin')
      const baseUrl = `http://127.0.0.1:${server.port}`

      // 1. Happy path: installs exe and validates checksum
      const okRun = await runProcess([
        pwsh!,
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        INSTALL_SCRIPT_PATH,
        '-InstallDir',
        installDir,
        '-ReleaseBaseUrl',
        baseUrl,
        '-Version',
        'v0.13.4',
        '-NoPathUpdate',
      ])
      expect(okRun.exitCode).toBe(0)
      const installedPath = path.join(installDir, 'ghc-proxy.exe')
      const installedBytes = new Uint8Array(await fs.readFile(installedPath))
      expect(Array.from(installedBytes)).toEqual(Array.from(payload))

      // 2. Corrupted checksum must fail and leave target intact
      serveBadChecksum = true
      const badInstallDir = path.join(tempDir, 'bin-bad')
      const badRun = await runProcess([
        pwsh!,
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        INSTALL_SCRIPT_PATH,
        '-InstallDir',
        badInstallDir,
        '-ReleaseBaseUrl',
        baseUrl,
        '-Version',
        'v0.13.4',
        '-NoPathUpdate',
      ])
      expect(badRun.exitCode).not.toBe(0)
      expect(badRun.stderr).toContain('SHA-256 mismatch')
      await expect(fs.access(path.join(badInstallDir, 'ghc-proxy.exe'))).rejects.toThrow()
    }
    finally {
      server.stop(true)
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  }, 30_000)
})
