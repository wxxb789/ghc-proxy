import { Buffer } from 'node:buffer'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach } from 'bun:test'

import { resetMscStagedHelperCache, resetMscTokenCache, setMscHelperRunner } from '~/clients/msc-auth'
import { setMscPayloadFileReader } from '~/clients/msc-auth-payload'

export const THIRTY_MINUTES = 30 * 60 * 1000

/** Builds a minimal structurally complete PE32+ buffer with an optional marker payload in `.text`. */
export function makeMinimalPeBuffer(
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

export function fakeRunner(stdout: string, code = 0, stderr = '') {
  return async () => ({ stdout, stderr, code })
}

export function payload(expiresInMs = THIRTY_MINUTES, accessToken = 'token-value'): string {
  return JSON.stringify({
    access_token: accessToken,
    expires_on: new Date(Date.now() + expiresInMs).toISOString(),
    tenant: 'tenant-id',
  })
}

export interface MscAuthTestHarness {
  temporaryDirs: Array<string>
  makeTempDir: (prefix: string) => string
  makeFile: (contents: string) => string
}

export function useMscAuthTestHarness(): MscAuthTestHarness {
  const temporaryDirs: Array<string> = []
  const originalExe = process.env.GHC_MSC_AUTH_EXE

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    temporaryDirs.push(dir)
    return dir
  }

  function makeFile(contents: string): string {
    const dir = makeTempDir('msc-auth-test-')
    const file = join(dir, 'msc-auth.exe')
    writeFileSync(file, contents)
    chmodSync(file, 0o755)
    return file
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

  return { temporaryDirs, makeTempDir, makeFile }
}
