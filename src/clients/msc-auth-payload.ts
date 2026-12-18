/**
 * Payload validation and hashing primitives for the Windows `msc-auth` helper.
 *
 * Staging verifies the complete PE payload, collects companion files
 * recursively, and validates staged directories without reading stale files
 * mid-cleanup.
 */
import type { Dirent } from 'node:fs'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export const HELPER_NAME = 'msc-auth.exe'
export const RUNTIME_DLL_NAME = 'msalruntime.dll'
const EXE_SUFFIX_RE = /\.exe$/i
const PE_BINARY_RE = /\.(?:exe|dll)$/i
const RUNTIME_SUBPATH_RE = /^runtimes\/[^/]+\/native\/msalruntime\.dll$/i
const JIT_RUNTIMECONFIG_SUFFIX = '.runtimeconfig.json'
const JIT_DEPS_SUFFIX = '.deps.json'
const HOSTFXR_UTF8 = Buffer.from('hostfxr.dll', 'utf8')
const HOSTFXR_UTF16LE = Buffer.from('hostfxr.dll', 'utf16le')
const STAGED_PAYLOAD_RE = /\.(?:exe|dll|runtimeconfig\.json|deps\.json|config)$/i

export interface PayloadFileEntry {
  /** POSIX-style relative path from helper directory (e.g. `msc-auth.exe` or `runtimes/win-x64/native/msalruntime.dll`). */
  relativePath: string
  sourcePath: string
  size: number
  sha256: string
}

export interface RetainedStagedHelper {
  stagedExe: string
  stagedDir: string
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath' | 'size' | 'sha256'>>
}

export interface MscAuthStageOptions {
  /** Override cache root directory (defaults to `%LOCALAPPDATA%\ghc-proxy\msc-auth` or `~/.cache/ghc-proxy/msc-auth`). */
  cacheRoot?: string
  /** Override safe helper path threshold (defaults to 180 chars). */
  maxPathLength?: number
  /** Override platform check (defaults to `process.platform`). */
  platform?: NodeJS.Platform
  /** Override temporary root directories checked for ephemeral installs (defaults to `%TEMP%`, `%TMP%`, `os.tmpdir()`). */
  tempRoots?: readonly string[]
  /** Override version label embedded in the staged directory name. */
  version?: string
}

export type PayloadFileStatAndHash = (filePath: string) => { size: number, sha256: string }

const defaultReadPayloadFile: PayloadFileStatAndHash = (filePath) => {
  const stat = statSync(filePath)
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${filePath}`)
  }
  return { size: stat.size, sha256: sha256File(filePath) }
}

let payloadFileReader: PayloadFileStatAndHash = defaultReadPayloadFile

/** Test hook: replace payload stat+hash reader to simulate mid-scan races; `undefined` restores it. */
export function setMscPayloadFileReader(reader?: PayloadFileStatAndHash): void {
  payloadFileReader = reader ?? defaultReadPayloadFile
}

export function canonicalizePath(filePath: string): string {
  const normalized = resolve(filePath)
  try {
    return realpathSync(normalized)
  }
  catch {
    return normalized
  }
}

export function hasRequiredRuntimeDll(
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath'>>,
): boolean {
  return entries.some((entry) => {
    const lower = entry.relativePath.toLowerCase()
    return lower === RUNTIME_DLL_NAME || RUNTIME_SUBPATH_RE.test(lower)
  })
}

export function isJitPayload(
  exeName: string,
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath'>>,
): boolean {
  const stem = exeName.replace(EXE_SUFFIX_RE, '').toLowerCase()
  const managedDll = `${stem}.dll`
  const runtimeConfig = `${stem}${JIT_RUNTIMECONFIG_SUFFIX}`
  const depsJson = `${stem}${JIT_DEPS_SUFFIX}`
  return entries.some((entry) => {
    const lower = entry.relativePath.toLowerCase()
    return lower === managedDll || lower === runtimeConfig || lower === depsJson
  })
}

export function hasRequiredJitCompanions(
  exeName: string,
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath'>>,
): boolean {
  const stem = exeName.replace(EXE_SUFFIX_RE, '').toLowerCase()
  const names = new Set(entries.map(entry => entry.relativePath.toLowerCase()))
  return names.has(`${stem}.dll`)
    && names.has(`${stem}${JIT_RUNTIMECONFIG_SUFFIX}`)
    && names.has(`${stem}${JIT_DEPS_SUFFIX}`)
}

export function findExeSha256(
  exeName: string,
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath' | 'sha256'>>,
): string | undefined {
  const lowerExe = exeName.toLowerCase()
  return entries.find(entry => entry.relativePath.toLowerCase() === lowerExe)?.sha256
}

export function isCompletePeBinary(buf: Buffer): boolean {
  if (buf.length < 0x40 || buf[0] !== 0x4D || buf[1] !== 0x5A) {
    return false
  }
  const peOffset = buf.readUInt32LE(0x3C)
  if (peOffset + 24 > buf.length) {
    return false
  }
  if (
    buf[peOffset] !== 0x50
    || buf[peOffset + 1] !== 0x45
    || buf[peOffset + 2] !== 0x00
    || buf[peOffset + 3] !== 0x00
  ) {
    return false
  }
  const numSections = buf.readUInt16LE(peOffset + 6)
  const optHeaderSize = buf.readUInt16LE(peOffset + 20)
  const optStart = peOffset + 24
  const secStart = optStart + optHeaderSize
  if (numSections === 0 || secStart + numSections * 40 > buf.length) {
    return false
  }
  for (let i = 0; i < numSections; i += 1) {
    const secOffset = secStart + i * 40
    const sizeOfRawData = buf.readUInt32LE(secOffset + 16)
    const pointerToRawData = buf.readUInt32LE(secOffset + 20)
    if (sizeOfRawData > 0 && pointerToRawData + sizeOfRawData > buf.length) {
      return false
    }
  }
  if (optHeaderSize >= 2 && optStart + 2 <= buf.length) {
    const magic = buf.readUInt16LE(optStart)
    const rvaCountOffset = magic === 0x10B ? optStart + 92 : magic === 0x20B ? optStart + 108 : -1
    const certEntryOffset = magic === 0x10B ? optStart + 128 : magic === 0x20B ? optStart + 144 : -1
    if (
      rvaCountOffset >= 0
      && certEntryOffset + 8 <= optStart + optHeaderSize
      && buf.readUInt32LE(rvaCountOffset) > 4
    ) {
      const certOffset = buf.readUInt32LE(certEntryOffset)
      const certSize = buf.readUInt32LE(certEntryOffset + 4)
      if (certSize > 0 && certOffset + certSize > buf.length) {
        return false
      }
    }
  }
  return true
}

export function arePePayloadBinariesComplete(entries: readonly PayloadFileEntry[]): boolean {
  for (const entry of entries) {
    if (!PE_BINARY_RE.test(entry.relativePath)) {
      continue
    }
    try {
      const bytes = readFileSync(entry.sourcePath)
      if (!isCompletePeBinary(bytes)) {
        return false
      }
    }
    catch {
      return false
    }
  }
  return true
}

export function isDotNetJitApphostBinary(exePath: string): boolean {
  try {
    const bytes = readFileSync(exePath)
    if (bytes.includes(HOSTFXR_UTF8) || bytes.includes(HOSTFXR_UTF16LE)) {
      return true
    }
    // .NET apphost stamps the UTF-8 NUL-terminated managed entry assembly
    // `<stem>.dll\0` (NativeAOT does not embed a UTF-8 `<stem>.dll\0`).
    const stem = basename(exePath).replace(EXE_SUFFIX_RE, '')
    if (stem.length > 0 && bytes.includes(Buffer.from(`${stem}.dll\0`, 'utf8'))) {
      return true
    }
    return false
  }
  catch {
    return false
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function collectPayloadEntries(exePath: string): PayloadFileEntry[] {
  const sourceDir = dirname(exePath)
  const exeName = basename(exePath)
  const relativePaths = new Set<string>([exeName])

  function walk(currentDir: string, prefix: string): void {
    let dirEntries: Dirent[]
    try {
      dirEntries = readdirSync(currentDir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of dirEntries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath, rel)
      }
      else if ((entry.isFile() || entry.isSymbolicLink()) && STAGED_PAYLOAD_RE.test(entry.name)) {
        try {
          if (statSync(fullPath).isFile()) {
            relativePaths.add(rel)
          }
        }
        catch {
          // Ignore broken symlinks.
        }
      }
    }
  }

  walk(sourceDir, '')

  const entries: PayloadFileEntry[] = []
  for (const relativePath of [...relativePaths].sort((a, b) => a.localeCompare(b))) {
    const sourcePath = join(sourceDir, ...relativePath.split('/'))
    const { size, sha256 } = payloadFileReader(sourcePath)
    entries.push({
      relativePath,
      sourcePath,
      size,
      sha256,
    })
  }
  return entries
}

/**
 * Scans a helper directory and hashes every payload file, returning `undefined`
 * instead of throwing if a file disappears or becomes unreadable mid-scan
 * (e.g. concurrent `%TEMP%` cleanup raising `ENOENT`/`EPERM`).
 */
export function tryCollectPayloadEntries(exePath: string): PayloadFileEntry[] | undefined {
  try {
    return collectPayloadEntries(exePath)
  }
  catch {
    return undefined
  }
}

export function computePayloadDigest(entries: readonly Pick<PayloadFileEntry, 'relativePath' | 'sha256'>[]): string {
  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(entry.relativePath.toLowerCase())
    hash.update('\0')
    hash.update(entry.sha256)
    hash.update('\n')
  }
  return hash.digest('hex')
}

export function isStagedFileValid(filePath: string, entry: Pick<PayloadFileEntry, 'size' | 'sha256'>): boolean {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile() || stat.size !== entry.size) {
      return false
    }
    return sha256File(filePath) === entry.sha256
  }
  catch {
    return false
  }
}

export function isStagedDirectoryValid(
  directory: string,
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath' | 'size' | 'sha256'>>,
): boolean {
  return entries.every(entry => isStagedFileValid(join(directory, ...entry.relativePath.split('/')), entry))
}
