/**
 * Credential source for the Microsoft 365 Copilot gateway.
 *
 * The helper (`msc-auth`, see msc-auth/README.md) talks to the Windows token
 * broker and prints `{ access_token, expires_on, tenant, username, scopes }`.
 * Nothing is cached on disk here: the access token lives in memory and is
 * re-acquired before it expires, which is what keeps the login silent.
 */
import type { Dirent } from 'node:fs'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { VERSION } from '~/util/version'

export interface MscToken {
  accessToken: string
  expiresOn: Date
  tenant: string
  username?: string
  homeAccountId?: string
  environment?: string
}

export interface MscTokenOptions {
  /** Explicit helper path; overrides GHC_MSC_AUTH_EXE and discovery. */
  exe?: string
  /** Broker home account id or exact account email passed to the helper. */
  account?: string
  /** Exact account UPN passed to the helper. */
  upn?: string
  /** Authority tenant passed to the helper. */
  tenant?: string
  timeoutMs?: number
}

export class MscAuthError extends Error {
  readonly code: number

  constructor(message: string, code: number) {
    super(message)
    this.name = 'MscAuthError'
    this.code = code
  }
}

const HELPER_NAME = 'msc-auth.exe'
const RUNTIME_DLL_NAME = 'msalruntime.dll'
const EXE_SUFFIX_RE = /\.exe$/i
const PE_BINARY_RE = /\.(?:exe|dll)$/i
const RUNTIME_SUBPATH_RE = /^runtimes\/[^/]+\/native\/msalruntime\.dll$/i
const JIT_RUNTIMECONFIG_SUFFIX = '.runtimeconfig.json'
const JIT_DEPS_SUFFIX = '.deps.json'
const HOSTFXR_UTF8 = Buffer.from('hostfxr.dll', 'utf8')
const HOSTFXR_UTF16LE = Buffer.from('hostfxr.dll', 'utf16le')
const STAGED_PAYLOAD_RE = /\.(?:exe|dll|runtimeconfig\.json|deps\.json|config)$/i
const GENERATION_SUFFIX_RE = /^[0-9a-f]{8}$/
const VERSION_SAFE_RE = /[^\w.-]/g
// .NET native DLL probing joins `runtimes\win-x64\native\msalruntime.dll` (39 chars)
// onto the helper directory, so any helper path beyond 180 chars risks exceeding
// Windows' legacy 260-char MAX_PATH ceiling when LongPathsEnabled is unset.
const WINDOWS_SAFE_HELPER_PATH_LENGTH = 180
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const REFRESH_SKEW_MS = 5 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_BUFFER = 1024 * 1024
const NEWLINE_RE = /\r?\n/
const TRAILING_CR_RE = /\r$/
const WINDOWS_LONG_PATH_ERROR_RE = /filename or extension is too long|0x800700ce|ERROR_FILENAME_EXCED_RANGE|ENAMETOOLONG/i

const cachedTokens = new Map<string, MscToken>()
const inflightTokens = new Map<string, Promise<MscToken>>()
const retainedStagedHelpers = new Map<string, RetainedStagedHelper>()
let cacheGeneration = 0

export function resetMscTokenCache(): void {
  cachedTokens.clear()
  inflightTokens.clear()
  cacheGeneration += 1
}

/** Test hook: clear in-process retained staged helper paths. */
export function resetMscStagedHelperCache(): void {
  retainedStagedHelpers.clear()
}

function credentialKey(options: MscTokenOptions): string {
  return JSON.stringify([options.exe ?? '', options.account ?? '', options.upn ?? '', options.tenant ?? ''])
}

interface PayloadFileEntry {
  /** POSIX-style relative path from helper directory (e.g. `msc-auth.exe` or `runtimes/win-x64/native/msalruntime.dll`). */
  relativePath: string
  sourcePath: string
  size: number
  sha256: string
}

interface RetainedStagedHelper {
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

type PayloadFileStatAndHash = (filePath: string) => { size: number, sha256: string }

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

function canonicalizePath(filePath: string): string {
  const normalized = resolve(filePath)
  try {
    return realpathSync(normalized)
  }
  catch {
    return normalized
  }
}

function hasRequiredRuntimeDll(
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath'>>,
): boolean {
  return entries.some((entry) => {
    const lower = entry.relativePath.toLowerCase()
    return lower === RUNTIME_DLL_NAME || RUNTIME_SUBPATH_RE.test(lower)
  })
}

function isJitPayload(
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

function hasRequiredJitCompanions(
  exeName: string,
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath'>>,
): boolean {
  const stem = exeName.replace(EXE_SUFFIX_RE, '').toLowerCase()
  const names = new Set(entries.map(entry => entry.relativePath.toLowerCase()))
  return names.has(`${stem}.dll`)
    && names.has(`${stem}${JIT_RUNTIMECONFIG_SUFFIX}`)
    && names.has(`${stem}${JIT_DEPS_SUFFIX}`)
}

function findExeSha256(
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

function arePePayloadBinariesComplete(entries: readonly PayloadFileEntry[]): boolean {
  for (const entry of entries) {
    if (!PE_BINARY_RE.test(entry.relativePath)) {
      continue
    }
    try {
      const bytes = readFileSync(entry.sourcePath)
      if (bytes.length >= 2 && bytes[0] === 0x4D && bytes[1] === 0x5A && !isCompletePeBinary(bytes)) {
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

function samePayloadIdentity(leftExePath: string, rightExePath: string): boolean {
  const leftEntries = tryCollectPayloadEntries(leftExePath)
  const rightEntries = tryCollectPayloadEntries(rightExePath)
  if (
    !leftEntries
    || !rightEntries
    || !isSourcePayloadComplete(leftExePath, leftEntries)
    || leftEntries.length !== rightEntries.length
  ) {
    return false
  }
  return computePayloadDigest(leftEntries) === computePayloadDigest(rightEntries)
}

export function findShorterHoistedPath(candidate: string): string {
  const normalized = canonicalizePath(candidate)
  const marker = `${sep}node_modules${sep}.`
  const markerIndex = normalized.toLowerCase().indexOf(marker.toLowerCase())
  if (markerIndex < 0) {
    return normalized
  }
  const hoisted = resolve(join(
    normalized.slice(0, markerIndex),
    'node_modules',
    'ghc-proxy',
    'dist',
    'msc-auth',
    HELPER_NAME,
  ))
  if (hoisted.length < normalized.length && existsSync(hoisted) && samePayloadIdentity(hoisted, normalized)) {
    return hoisted
  }
  return normalized
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function defaultTempRoots(): string[] {
  const roots = new Set<string>()
  for (const candidate of [process.env.TEMP, process.env.TMP, os.tmpdir()]) {
    const trimmed = candidate?.trim()
    if (trimmed) {
      roots.add(resolve(trimmed))
      roots.add(canonicalizePath(trimmed))
    }
  }
  return [...roots]
}

function isPathInsideDirectory(targetPath: string, directoryPath: string, caseInsensitive: boolean): boolean {
  const left = caseInsensitive ? targetPath.toLowerCase() : targetPath
  const right = caseInsensitive ? directoryPath.toLowerCase() : directoryPath
  const rel = relative(right, left)
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !rel.startsWith(sep) && !rel.includes(':'))
}

function isUnderTempDirectory(filePath: string, platform: NodeJS.Platform, tempRoots?: readonly string[]): boolean {
  const roots = tempRoots ? tempRoots.map(root => resolve(root)) : defaultTempRoots()
  const resolvedTarget = resolve(filePath)
  const realTarget = canonicalizePath(resolvedTarget)
  const caseInsensitive = platform === 'win32'
  for (const root of roots) {
    if (
      isPathInsideDirectory(resolvedTarget, root, caseInsensitive)
      || isPathInsideDirectory(realTarget, root, caseInsensitive)
    ) {
      return true
    }
  }
  return false
}

function defaultMscAuthCacheRoot(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim()
    if (localAppData) {
      return join(localAppData, 'ghc-proxy', 'msc-auth')
    }
    return join(os.homedir(), 'AppData', 'Local', 'ghc-proxy', 'msc-auth')
  }
  const xdgCache = process.env.XDG_CACHE_HOME?.trim()
  if (xdgCache) {
    return join(xdgCache, 'ghc-proxy', 'msc-auth')
  }
  return join(os.homedir(), '.cache', 'ghc-proxy', 'msc-auth')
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
function tryCollectPayloadEntries(exePath: string): PayloadFileEntry[] | undefined {
  try {
    return collectPayloadEntries(exePath)
  }
  catch {
    return undefined
  }
}
function computePayloadDigest(entries: readonly Pick<PayloadFileEntry, 'relativePath' | 'sha256'>[]): string {
  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(entry.relativePath.toLowerCase())
    hash.update('\0')
    hash.update(entry.sha256)
    hash.update('\n')
  }
  return hash.digest('hex')
}

function isStagedFileValid(filePath: string, entry: Pick<PayloadFileEntry, 'size' | 'sha256'>): boolean {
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

function isStagedDirectoryValid(
  directory: string,
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'relativePath' | 'size' | 'sha256'>>,
): boolean {
  return entries.every(entry => isStagedFileValid(join(directory, ...entry.relativePath.split('/')), entry))
}

function isSourcePayloadComplete(
  exePath: string,
  entries: readonly PayloadFileEntry[],
  retained?: RetainedStagedHelper,
): boolean {
  if (entries.length === 0 || !hasRequiredRuntimeDll(entries)) {
    return false
  }
  if (!arePePayloadBinariesComplete(entries)) {
    return false
  }
  const exeName = basename(exePath)
  if (isJitPayload(exeName, entries) || isDotNetJitApphostBinary(exePath)) {
    if (!hasRequiredJitCompanions(exeName, entries)) {
      return false
    }
  }
  else if (retained && isJitPayload(exeName, retained.entries)) {
    // Same JIT apphost EXE with all JIT companions gone indicates partial
    // cleanup (keep retained cache); a different EXE hash with no JIT markers
    // allows upgrading in place from JIT to a 2-file NativeAOT payload.
    const currentExeSha256 = findExeSha256(exeName, entries)
    const retainedExeSha256 = findExeSha256(exeName, retained.entries)
    if (!currentExeSha256 || currentExeSha256 === retainedExeSha256) {
      return false
    }
  }
  if (!retained) {
    return true
  }
  // If files disappeared from a previously verified source directory without
  // any file being added or updated, treat it as partial cleanup (e.g. %TEMP%
  // SilentCleanup) and preserve the intact retained staged copy.
  const currentNames = new Set(entries.map(entry => entry.relativePath.toLowerCase()))
  const missingPrevious = retained.entries.some(
    prev => !currentNames.has(prev.relativePath.toLowerCase()),
  )
  if (missingPrevious) {
    const previousByName = new Map(retained.entries.map(prev => [prev.relativePath.toLowerCase(), prev.sha256]))
    const anyChangedOrAdded = entries.some(
      entry => previousByName.get(entry.relativePath.toLowerCase()) !== entry.sha256,
    )
    if (!anyChangedOrAdded) {
      return false
    }
  }
  return true
}

function isFreshSourceReadyForReplacement(
  exePath: string,
  retained?: RetainedStagedHelper,
): PayloadFileEntry[] | undefined {
  const entries = tryCollectPayloadEntries(exePath)
  if (!entries || !isSourcePayloadComplete(exePath, entries, retained)) {
    return undefined
  }
  return entries
}
function resolveAndStageForExecution(
  exePath: string,
  options: MscAuthStageOptions = {},
): { stagedExe: string, retained?: RetainedStagedHelper } {
  const platform = options.platform ?? process.platform
  const cacheRoot = options.cacheRoot ?? defaultMscAuthCacheRoot(platform)
  const normalized = resolveSourceExeForStaging(exePath)
  const stagedExe = ensureShortMscAuthExe(exePath, options)
  const retained = retainedStagedHelpers.get(`${normalized}\0${cacheRoot}`)
  return { stagedExe, retained }
}

function findReusableGenerationDir(
  cacheRoot: string,
  baseName: string,
  exeName: string,
  entries: readonly PayloadFileEntry[],
  maxExePathLength: number | undefined,
): string | undefined {
  const prefix = `${baseName}-`
  let dirEntries: Dirent[]
  try {
    dirEntries = readdirSync(cacheRoot, { withFileTypes: true })
  }
  catch {
    return undefined
  }
  const candidates = dirEntries
    .filter(entry =>
      entry.isDirectory()
      && entry.name.startsWith(prefix)
      && GENERATION_SUFFIX_RE.test(entry.name.slice(prefix.length)),
    )
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))

  for (const name of candidates) {
    const candidateDir = join(cacheRoot, name)
    if (maxExePathLength !== undefined && join(candidateDir, exeName).length >= maxExePathLength) {
      continue
    }
    if (isStagedDirectoryValid(candidateDir, entries)) {
      return candidateDir
    }
  }
  return undefined
}

/**
 * Publishes a verified staged payload into an immutable directory under
 * `cacheRoot`. Existing published directories are never mutated, renamed away,
 * or deleted so a concurrent spawner can never lose a valid directory.
 */
function publishStagedDirectory(
  cacheRoot: string,
  baseStageDir: string,
  exeName: string,
  entries: readonly PayloadFileEntry[],
  maxExePathLength: number | undefined,
): string | undefined {
  if (
    (maxExePathLength === undefined || join(baseStageDir, exeName).length < maxExePathLength)
    && isStagedDirectoryValid(baseStageDir, entries)
  ) {
    return baseStageDir
  }

  const baseName = basename(baseStageDir)
  const baseExists = existsSync(baseStageDir)
  if (baseExists) {
    const reusable = findReusableGenerationDir(cacheRoot, baseName, exeName, entries, maxExePathLength)
    if (reusable) {
      return reusable
    }
  }

  const targetDir = baseExists
    ? join(cacheRoot, `${baseName}-${randomBytes(4).toString('hex')}`)
    : baseStageDir

  if (maxExePathLength !== undefined && join(targetDir, exeName).length >= maxExePathLength) {
    return undefined
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tempDir = join(cacheRoot, `.stage-${baseName}-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    mkdirSync(tempDir, { recursive: true })
    for (const entry of entries) {
      const destPath = join(tempDir, ...entry.relativePath.split('/'))
      mkdirSync(dirname(destPath), { recursive: true })
      copyFileSync(entry.sourcePath, destPath)
      if (!isStagedFileValid(destPath, entry)) {
        return undefined
      }
    }
    if (!isStagedDirectoryValid(tempDir, entries)) {
      return undefined
    }

    try {
      renameSync(tempDir, targetDir)
      if (isStagedDirectoryValid(targetDir, entries)) {
        return targetDir
      }
    }
    catch {
      // A concurrent process may have published targetDir first.
      if (isStagedDirectoryValid(targetDir, entries)) {
        return targetDir
      }
      // If baseStageDir was populated concurrently with corrupted contents,
      // publish into a fresh immutable generation directory instead of moving
      // or deleting baseStageDir.
      if (targetDir === baseStageDir) {
        const reusable = findReusableGenerationDir(cacheRoot, baseName, exeName, entries, maxExePathLength)
        if (reusable) {
          return reusable
        }
        const genDir = join(cacheRoot, `${baseName}-${randomBytes(4).toString('hex')}`)
        if (maxExePathLength === undefined || join(genDir, exeName).length < maxExePathLength) {
          try {
            renameSync(tempDir, genDir)
            if (isStagedDirectoryValid(genDir, entries)) {
              return genDir
            }
          }
          catch {
            return undefined
          }
        }
      }
    }
    return undefined
  }
  finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function getRetainedStagedHelper(sourceKey: string): string | undefined {
  const retained = retainedStagedHelpers.get(sourceKey)
  if (!retained) {
    return undefined
  }
  if (isStagedDirectoryValid(retained.stagedDir, retained.entries)) {
    return retained.stagedExe
  }
  retainedStagedHelpers.delete(sourceKey)
  return undefined
}

function resolveSourceExeForStaging(exePath: string): string {
  const resolved = resolve(exePath)
  const real = canonicalizePath(resolved)
  // If `resolved` is a shorter symlink/junction pointing to a deeper store
  // target (e.g. hoisted `node_modules\ghc-proxy` -> `.mise\...`), preserve
  // the shorter path so callers do not needlessly stage when the junction
  // path itself is already well below MAX_PATH.
  return resolved.length < real.length ? resolved : real
}

/**
 * Copies the helper executable and its adjacent `.dll`/`.exe` payload into a
 * short, stable, version+hash-keyed user cache directory (outside `%TEMP%`)
 * when on Windows and the resolved path would risk exceeding legacy MAX_PATH.
 *
 * Returns the original path when staging is unnecessary, would not shorten the
 * path, or fails (letting callers attempt direct execution).
 */
export function ensureShortMscAuthExe(exePath: string, options: MscAuthStageOptions = {}): string {
  const platform = options.platform ?? process.platform
  const maxPathLength = options.maxPathLength ?? WINDOWS_SAFE_HELPER_PATH_LENGTH
  const normalized = resolveSourceExeForStaging(exePath)
  if (platform !== 'win32') {
    return normalized
  }
  const underTemp = isUnderTempDirectory(normalized, platform, options.tempRoots)
  const needsStaging = underTemp
    || normalized.length > maxPathLength
    || join(dirname(normalized), RUNTIME_DLL_NAME).length > maxPathLength
  if (!needsStaging) {
    return normalized
  }

  const cacheRoot = options.cacheRoot ?? defaultMscAuthCacheRoot(platform)
  const retentionKey = `${normalized}\0${cacheRoot}`
  const retained = getRetainedStagedHelper(retentionKey)
  const retainedEntry = retained ? retainedStagedHelpers.get(retentionKey) : undefined
  if (retained && !existsSync(normalized)) {
    return retained
  }

  try {
    const entries = isFreshSourceReadyForReplacement(normalized, retainedEntry)
    if (!entries) {
      return retained ?? normalized
    }
    const digest = computePayloadDigest(entries)
    if (retained && retainedEntry && computePayloadDigest(retainedEntry.entries) === digest) {
      return retained
    }

    const fingerprint = digest.slice(0, 16)
    const versionTag = (options.version ?? VERSION).replace(VERSION_SAFE_RE, '_') || '0'
    const baseStageDir = join(cacheRoot, `${versionTag}-${fingerprint}`)
    const exeName = basename(normalized)

    // Short-path staging must shorten the path unless we are relocating an
    // ephemeral %TEMP% install into a persistent cache directory.
    const maxExePathLength = underTemp ? undefined : normalized.length
    const publishedDir = publishStagedDirectory(cacheRoot, baseStageDir, exeName, entries, maxExePathLength)
    if (!publishedDir) {
      return retained ?? normalized
    }

    const stagedExe = join(publishedDir, exeName)
    retainedStagedHelpers.set(retentionKey, {
      stagedExe,
      stagedDir: publishedDir,
      entries: entries.map(({ relativePath, size, sha256 }) => ({ relativePath, size, sha256 })),
    })
    return stagedExe
  }
  catch {
    return retained ?? normalized
  }
}

/**
 * Resolves the first viable helper from an ordered candidate list.
 *
 * On Windows, each candidate's verified in-process retained staged helper is
 * checked before falling through to lower-precedence candidates so `%TEMP%`
 * cleanup never silently demotes a higher-precedence helper to a `cwd` binary.
 */
export function resolveMscAuthFromCandidates(
  candidates: readonly string[],
  options: MscAuthStageOptions = {},
): string {
  const platform = options.platform ?? process.platform
  const cacheRoot = options.cacheRoot ?? defaultMscAuthCacheRoot(platform)

  for (const candidate of candidates) {
    if (platform !== 'win32') {
      if (existsSync(candidate)) {
        return candidate
      }
      continue
    }

    const candidateRetentionKey = `${candidate}\0${cacheRoot}`
    const retained = getRetainedStagedHelper(candidateRetentionKey)

    if (existsSync(candidate)) {
      const resolvedCandidate = findShorterHoistedPath(candidate)
      if (retained) {
        const retainedRecord = retainedStagedHelpers.get(candidateRetentionKey)
        if (retainedRecord && !isFreshSourceReadyForReplacement(resolvedCandidate, retainedRecord)) {
          return retained
        }
      }
      const { stagedExe, retained: freshRetained } = resolveAndStageForExecution(resolvedCandidate, options)
      if (freshRetained) {
        retainedStagedHelpers.set(candidateRetentionKey, freshRetained)
        return stagedExe
      }
      if (retained) {
        return retained
      }
      return stagedExe
    }

    if (retained) {
      return retained
    }
  }

  throw new MscAuthError(
    `msc-auth helper not found; set GHC_MSC_AUTH_EXE. Tried: ${candidates.join(', ')}`,
    2,
  )
}

/**
 * Locates the helper: explicit path, environment override, then the bundled
 * `dist/msc-auth/` payload and the repository build output.
 *
 * Explicit and `GHC_MSC_AUTH_EXE` overrides are returned verbatim without
 * staging; discovered paths are canonicalized and, on Windows when too long
 * for legacy MAX_PATH DLL probing, staged into a short user cache directory.
 */
export function resolveMscAuthExe(explicit?: string): string {
  const override = explicit ?? process.env.GHC_MSC_AUTH_EXE
  if (override) {
    const retainedOverride = process.platform === 'win32'
      ? getRetainedStagedHelper(override)
      : undefined
    if (existsSync(override)) {
      if (retainedOverride) {
        const retainedRecord = retainedStagedHelpers.get(override)
        if (retainedRecord) {
          const freshEntries = isFreshSourceReadyForReplacement(override, retainedRecord)
          if (!freshEntries || computePayloadDigest(freshEntries) === computePayloadDigest(retainedRecord.entries)) {
            return retainedOverride
          }
          const { stagedExe, retained: refreshed } = resolveAndStageForExecution(override, { maxPathLength: 0 })
          if (refreshed) {
            retainedStagedHelpers.set(override, refreshed)
            return stagedExe
          }
        }
      }
      return override
    }
    if (retainedOverride) {
      return retainedOverride
    }
    throw new MscAuthError(`msc-auth helper override not found: ${override}`, 2)
  }
  const candidates = [
    join(MODULE_DIR, 'msc-auth', HELPER_NAME),
    join(MODULE_DIR, '..', '..', 'dist', 'msc-auth', HELPER_NAME),
    join(process.cwd(), 'dist', 'msc-auth', HELPER_NAME),
    join(
      process.cwd(),
      'msc-auth',
      'bin',
      'Release',
      'net10.0-windows10.0.19041.0',
      'win-x64',
      HELPER_NAME,
    ),
  ]

  return resolveMscAuthFromCandidates(candidates)
}

interface HelperRun {
  stdout: string
  stderr: string
  code: number
}

export type MscHelperRunner = (
  exe: string,
  args: string[],
  timeoutMs: number,
) => Promise<HelperRun>

function runHelper(exe: string, args: string[], timeoutMs: number): Promise<HelperRun> {
  const { promise, resolve, reject } = Promise.withResolvers<HelperRun>()
  execFile(
    exe,
    args,
    { timeout: timeoutMs, windowsHide: true, maxBuffer: MAX_BUFFER },
    (error, stdout, stderr) => {
      const rawCode = (error as { code?: unknown } | null)?.code
      if (error && typeof rawCode !== 'number') {
        reject(new MscAuthError(`msc-auth could not run: ${error.message}`, 2))
        return
      }
      resolve({
        stdout,
        stderr,
        code: typeof rawCode === 'number' ? rawCode : 0,
      })
    },
  )
  return promise
}

let helperRunner: MscHelperRunner = runHelper

/** Test hook: replace the process-spawning runner; `undefined` restores it. */
export function setMscHelperRunner(runner?: MscHelperRunner): void {
  helperRunner = runner ?? runHelper
}

async function executeHelper(
  exe: string,
  args: string[],
  timeoutMs: number,
): Promise<HelperRun> {
  try {
    const result = await helperRunner(exe, args, timeoutMs)
    if (result.code !== 0 && process.platform === 'win32' && WINDOWS_LONG_PATH_ERROR_RE.test(result.stderr)) {
      const { stagedExe, retained } = resolveAndStageForExecution(exe, { maxPathLength: 0 })
      if (stagedExe !== exe && stagedExe !== resolveSourceExeForStaging(exe)) {
        if (retained) {
          retainedStagedHelpers.set(exe, retained)
        }
        return helperRunner(stagedExe, args, timeoutMs)
      }
    }
    return result
  }
  catch (error) {
    if (
      process.platform === 'win32'
      && error instanceof MscAuthError
      && WINDOWS_LONG_PATH_ERROR_RE.test(error.message)
    ) {
      const { stagedExe, retained } = resolveAndStageForExecution(exe, { maxPathLength: 0 })
      if (stagedExe !== exe && stagedExe !== resolveSourceExeForStaging(exe)) {
        if (retained) {
          retainedStagedHelpers.set(exe, retained)
        }
        return helperRunner(stagedExe, args, timeoutMs)
      }
    }
    throw error
  }
}

/** Keeps the diagnostic lines and drops MSAL's informational noise. */
function describeFailure(code: number, stderr: string): string {
  const lines = stderr.split(NEWLINE_RE).map(line => line.trim()).filter(Boolean)
  const own = lines.filter(line => line.startsWith('[msc-auth]'))
  const msal = lines.filter(line => line.startsWith('[msal:Error]'))
  // Prefer the helper's own diagnostics; MSAL lines are the fallback because
  // they describe the broker internals rather than the user-visible cause.
  const detail = (own.length > 0 ? own : msal).slice(-3).join(' | ')
  const hint = code === 2
    ? ' (no broker account matched; run msc-auth --accounts or --interactive once)'
    : code === 3
      ? ' (the selected account could not obtain a gateway token; pick another account)'
      : ''
  return `msc-auth exited ${code}${hint}: ${detail || 'no diagnostics'}`.slice(0, 600)
}

export interface MscAccount {
  upn: string
  homeAccountId: string
  environment: string
}

/**
 * Lists the accounts the Windows token broker exposes. The helper prints
 * `upn<TAB>homeAccountId<TAB>environment` on stdout; diagnostics stay on stderr.
 */
export async function listMscAccounts(
  options: { exe?: string, timeoutMs?: number } = {},
): Promise<MscAccount[]> {
  const exe = resolveMscAuthExe(options.exe)
  const { stdout, stderr, code } = await executeHelper(
    exe,
    ['--accounts'],
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  )
  if (code !== 0) {
    throw new MscAuthError(describeFailure(code, stderr), code)
  }

  return stdout
    .split(NEWLINE_RE)
    .map(line => line.replace(TRAILING_CR_RE, ''))
    .filter(Boolean)
    .map((line) => {
      const [upn, homeAccountId, environment] = line.split('\t')
      return { upn: upn ?? '', homeAccountId: homeAccountId ?? '', environment: environment ?? '' }
    })
    .filter(account => account.homeAccountId)
}

interface HelperPayload {
  access_token?: unknown
  expires_on?: unknown
  tenant?: unknown
  username?: unknown
  home_account_id?: unknown
  environment?: unknown
}

async function acquire(options: MscTokenOptions, interactive = false): Promise<MscToken> {
  const exe = resolveMscAuthExe(options.exe)
  const args = ['--json']
  if (interactive) {
    args.push('--interactive')
  }
  if (options.account) {
    args.push('--account', options.account)
  }
  else if (options.upn) {
    args.push('--upn', options.upn)
  }
  if (options.tenant) {
    args.push('--tenant', options.tenant)
  }

  const { stdout, stderr, code } = await executeHelper(
    exe,
    args,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  )
  if (code !== 0) {
    throw new MscAuthError(describeFailure(code, stderr), code)
  }

  let payload: HelperPayload
  try {
    payload = JSON.parse(stdout) as HelperPayload
  }
  catch {
    throw new MscAuthError('msc-auth returned non-JSON output; rebuild or update the helper.', 3)
  }

  const accessToken = typeof payload.access_token === 'string' ? payload.access_token : ''
  const expiresOnRaw = typeof payload.expires_on === 'string' ? payload.expires_on : ''
  const expiresOn = new Date(expiresOnRaw)
  if (!accessToken || Number.isNaN(expiresOn.getTime())) {
    throw new MscAuthError('msc-auth returned no usable access_token/expires_on', 3)
  }

  return {
    accessToken,
    expiresOn,
    tenant: typeof payload.tenant === 'string' ? payload.tenant : '',
    username: typeof payload.username === 'string' ? payload.username : undefined,
    homeAccountId: typeof payload.home_account_id === 'string' ? payload.home_account_id : undefined,
    environment: typeof payload.environment === 'string' ? payload.environment : undefined,
  }
}

/** Opens WAM only on an explicit Dashboard sign-in action; never returns a token. */
export async function signInMscAccount(options: { exe?: string, upn?: string } = {}): Promise<MscAccount> {
  const token = await acquire({ ...options, timeoutMs: 120_000 }, true)
  if (!token.homeAccountId) {
    throw new MscAuthError('msc-auth returned no broker account identity; rebuild or update the helper.', 3)
  }
  resetMscTokenCache()
  return {
    upn: token.username ?? '',
    homeAccountId: token.homeAccountId,
    environment: token.environment ?? '',
  }
}

function startAcquisition(key: string, options: MscTokenOptions): Promise<MscToken> {
  const generation = cacheGeneration
  const promise = acquire(options).then((token) => {
    if (generation === cacheGeneration) {
      cachedTokens.set(key, token)
    }
    return token
  })
  inflightTokens.set(key, promise)
  const clear = () => {
    if (inflightTokens.get(key) === promise) {
      inflightTokens.delete(key)
    }
  }
  void promise.then(clear, clear)
  return promise
}

/**
 * Returns a gateway token, re-acquiring through the helper when it is within
 * five minutes of expiry. Concurrent callers with the same credential identity
 * share one acquisition.
 */
export async function getMscToken(options: MscTokenOptions = {}): Promise<MscToken> {
  const key = credentialKey(options)
  const cached = cachedTokens.get(key)
  if (cached && cached.expiresOn.getTime() - Date.now() > REFRESH_SKEW_MS) {
    return cached
  }

  return inflightTokens.get(key) ?? startAcquisition(key, options)
}
