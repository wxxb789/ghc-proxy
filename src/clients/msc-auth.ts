/**
 * Credential source for the Microsoft 365 Copilot gateway.
 *
 * The helper (`msc-auth`, see msc-auth/README.md) talks to the Windows token
 * broker and prints `{ access_token, expires_on, tenant, username, scopes }`.
 * Nothing is cached on disk here: the access token lives in memory and is
 * re-acquired before it expires, which is what keeps the login silent.
 */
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
const STAGED_PAYLOAD_RE = /\.(?:exe|dll|runtimeconfig\.json|deps\.json|config)$/i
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
  name: string
  sourcePath: string
  size: number
  sha256: string
}

interface RetainedStagedHelper {
  stagedExe: string
  stagedDir: string
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'name' | 'size' | 'sha256'>>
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

function canonicalizePath(filePath: string): string {
  const normalized = resolve(filePath)
  try {
    return realpathSync(normalized)
  }
  catch {
    return normalized
  }
}

function samePayloadIdentity(leftExePath: string, rightExePath: string): boolean {
  try {
    if (realpathSync(leftExePath) === realpathSync(rightExePath)) {
      return true
    }
  }
  catch {
    // Fall back to full payload digest equality when realpath fails.
  }
  try {
    const leftEntries = collectPayloadEntries(leftExePath)
    const rightEntries = collectPayloadEntries(rightExePath)
    if (leftEntries.length === 0 || leftEntries.length !== rightEntries.length) {
      return false
    }
    return computePayloadDigest(leftEntries) === computePayloadDigest(rightEntries)
  }
  catch {
    return false
  }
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
  const names = new Set<string>([exeName])

  try {
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      if (
        entry.isFile()
        && STAGED_PAYLOAD_RE.test(entry.name)
      ) {
        names.add(entry.name)
      }
    }
  }
  catch {
    // Fall back to the executable itself if the parent directory cannot be enumerated.
  }

  const entries: PayloadFileEntry[] = []
  for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
    const sourcePath = join(sourceDir, name)
    const stat = statSync(sourcePath)
    if (!stat.isFile()) {
      continue
    }
    entries.push({
      name,
      sourcePath,
      size: stat.size,
      sha256: sha256File(sourcePath),
    })
  }
  return entries
}

function computePayloadDigest(entries: readonly Pick<PayloadFileEntry, 'name' | 'sha256'>[]): string {
  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(entry.name.toLowerCase())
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
  entries: ReadonlyArray<Pick<PayloadFileEntry, 'name' | 'size' | 'sha256'>>,
): boolean {
  return entries.every(entry => isStagedFileValid(join(directory, entry.name), entry))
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

function publishStagedDirectory(
  cacheRoot: string,
  stageDir: string,
  entries: readonly PayloadFileEntry[],
): boolean {
  if (isStagedDirectoryValid(stageDir, entries)) {
    return true
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tempDir = join(cacheRoot, `.stage-${basename(stageDir)}-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    mkdirSync(tempDir, { recursive: true })
    for (const entry of entries) {
      const destPath = join(tempDir, entry.name)
      copyFileSync(entry.sourcePath, destPath)
      if (!isStagedFileValid(destPath, entry)) {
        return false
      }
    }
    if (!isStagedDirectoryValid(tempDir, entries)) {
      return false
    }

    // Replace any incomplete/corrupted preexisting target directory out of the
    // way before atomically publishing the verified staging directory.
    if (existsSync(stageDir)) {
      if (isStagedDirectoryValid(stageDir, entries)) {
        return true
      }
      const quarantineDir = join(cacheRoot, `.stale-${basename(stageDir)}-${process.pid}-${randomBytes(6).toString('hex')}`)
      try {
        renameSync(stageDir, quarantineDir)
        rmSync(quarantineDir, { recursive: true, force: true })
      }
      catch {
        // Another process may be publishing or holding a handle in stageDir;
        // fall through to publish attempt and final verification.
      }
    }

    try {
      renameSync(tempDir, stageDir)
    }
    catch {
      // A concurrent process may have published stageDir first; verify below.
    }
    return isStagedDirectoryValid(stageDir, entries)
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
  if (retained && !existsSync(normalized)) {
    return retained
  }

  try {
    const entries = collectPayloadEntries(normalized)
    if (entries.length === 0) {
      return retained ?? normalized
    }
    const fingerprint = computePayloadDigest(entries).slice(0, 16)
    const versionTag = (options.version ?? VERSION).replace(VERSION_SAFE_RE, '_') || '0'
    const stageDir = join(cacheRoot, `${versionTag}-${fingerprint}`)
    const stagedExe = join(stageDir, basename(normalized))

    // Short-path staging must shorten the path unless we are relocating an
    // ephemeral %TEMP% install into a persistent cache directory.
    if (!underTemp && stagedExe.length >= normalized.length) {
      return normalized
    }

    if (!publishStagedDirectory(cacheRoot, stageDir, entries)) {
      return retained ?? normalized
    }

    retainedStagedHelpers.set(retentionKey, {
      stagedExe,
      stagedDir: stageDir,
      entries: entries.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
    })
    return stagedExe
  }
  catch {
    return retained ?? normalized
  }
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
    if (existsSync(override))
      return override
    if (process.platform === 'win32') {
      const retainedOverride = getRetainedStagedHelper(override)
      if (retainedOverride) {
        return retainedOverride
      }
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

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      if (process.platform !== 'win32') {
        return candidate
      }
      const resolvedCandidate = findShorterHoistedPath(candidate)
      const { stagedExe, retained } = resolveAndStageForExecution(resolvedCandidate)
      if (retained) {
        retainedStagedHelpers.set(candidate, retained)
      }
      return stagedExe
    }
  }

  if (process.platform === 'win32') {
    for (const candidate of candidates) {
      const retained = getRetainedStagedHelper(candidate)
      if (retained) {
        return retained
      }
    }
  }

  throw new MscAuthError(
    `msc-auth helper not found; set GHC_MSC_AUTH_EXE. Tried: ${candidates.join(', ')}`,
    2,
  )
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
