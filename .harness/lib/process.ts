import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const DEFAULT_TIMEOUT_MS = 300_000
const DEFAULT_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD']
const BATCH_METACHARACTERS = /[&|<>^%!"()]/
const BATCH_EXTENSION = /\.(?:cmd|bat)$/i

export interface RunOptions {
  cwd: string
  timeoutMs?: number
  env?: Record<string, string | undefined>
}

export interface RunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  setupError?: string
}

export interface ResolveOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  cwd?: string
  isFile?: (candidate: string) => boolean
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function normalizeOutput(text: string): string {
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

export function hasBatchMetacharacters(args: readonly string[]): boolean {
  return args.some(arg =>
    BATCH_METACHARACTERS.test(arg)
    || arg.includes('\r')
    || arg.includes('\n')
    || arg.includes('\0'),
  )
}

export function validateInvocation(
  executable: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32' || !BATCH_EXTENSION.test(executable))
    return undefined
  if (!hasBatchMetacharacters(args))
    return undefined
  return `refusing shell metacharacters for Windows batch shim ${executable}`
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const exact = env[name]
  if (exact !== undefined)
    return exact

  const target = name.toUpperCase()
  let match: string | undefined
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && value !== undefined)
      match = value
  }
  return match
}

function splitPathList(value: string | undefined, separator: string): string[] {
  if (!value)
    return []
  return value
    .split(separator)
    .map((entry) => {
      const trimmed = entry.trim()
      return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
        ? trimmed.slice(1, -1)
        : trimmed
    })
    .filter(entry => entry.length > 0)
}

function extensionSuffixes(extensions: readonly string[]): string[] {
  const suffixes: string[] = []
  const seen = new Set<string>()
  for (const extension of extensions) {
    const key = extension.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    suffixes.push(extension)
  }
  return suffixes
}

function executableExtensions(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32')
    return []
  const extensions = splitPathList(envValue(env, 'PATHEXT'), ';')
    .filter(extension => extension.startsWith('.'))
  return extensionSuffixes(extensions.length > 0 ? extensions : DEFAULT_PATHEXT)
}

function hasKnownExtension(name: string, extensions: readonly string[]): boolean {
  const extension = path.extname(name).toLowerCase()
  return extension.length > 0 && extensions.some(candidate => candidate.toLowerCase() === extension)
}

function defaultIsFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  }
  catch {
    return false
  }
}

export function resolveExecutable(name: string, options: ResolveOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const isFile = options.isFile ?? defaultIsFile

  if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) {
    const base = path.isAbsolute(name) ? name : path.resolve(options.cwd ?? process.cwd(), name)
    if (platform !== 'win32')
      return isFile(base) ? base : undefined
    const extensions = executableExtensions(env, platform)
    const suffixes = hasKnownExtension(name, extensions) ? [''] : extensions
    for (const suffix of suffixes) {
      const candidate = `${base}${suffix}`
      if (isFile(candidate))
        return candidate
    }
    return undefined
  }

  const directories = splitPathList(envValue(env, 'PATH'), platform === 'win32' ? ';' : ':')
  if (directories.length === 0)
    return undefined

  if (platform !== 'win32') {
    for (const directory of directories) {
      const candidate = path.join(directory, name)
      if (isFile(candidate))
        return candidate
    }
    return undefined
  }

  const extensions = executableExtensions(env, platform)
  const suffixes = hasKnownExtension(name, extensions) ? [''] : extensions

  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = path.join(directory, `${name}${suffix}`)
      if (isFile(candidate))
        return candidate
    }
  }
  return undefined
}

function setupErrorResult(message: string): RunResult {
  return { exitCode: null, stdout: '', stderr: message, timedOut: false, setupError: message }
}

function readTextFile(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8')
  }
  catch {
    return ''
  }
}

function waitForExit(proc: Bun.Subprocess, timeoutMs: number): Promise<boolean> {
  const timeout = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => timeout.resolve(true), timeoutMs)
  const exited = proc.exited.then(() => false)
  return Promise.race([exited, timeout.promise]).finally(() => clearTimeout(timer))
}

async function settle(proc: Bun.Subprocess): Promise<void> {
  const timeout = Promise.withResolvers<void>()
  const timer = setTimeout(() => timeout.resolve(), 5_000)
  try {
    await Promise.race([proc.exited, timeout.promise])
  }
  finally {
    clearTimeout(timer)
  }
}

async function terminateTree(proc: Bun.Subprocess): Promise<void> {
  if (process.platform === 'win32') {
    const taskkill = resolveExecutable('taskkill')
    if (taskkill) {
      try {
        Bun.spawnSync([taskkill, '/PID', String(proc.pid), '/T', '/F'], {
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
          windowsHide: true,
        })
      }
      catch {
        // Best effort; the direct kill below still runs.
      }
    }
    try {
      proc.kill()
    }
    catch {
      // Already exited.
    }
    await settle(proc)
    return
  }

  try {
    process.kill(-proc.pid, 'SIGKILL')
  }
  catch {
    try {
      proc.kill()
    }
    catch {
      // Already exited.
    }
  }
  await settle(proc)
}

export async function runCommand(argv: readonly string[], options: RunOptions): Promise<RunResult> {
  if (argv.length === 0)
    return setupErrorResult('empty command')

  const executable = resolveExecutable(argv[0], { cwd: options.cwd, env: options.env })
  if (!executable)
    return setupErrorResult(`executable not found on PATH: ${argv[0]}`)

  const invocationError = validateInvocation(executable, argv.slice(1))
  if (invocationError)
    return setupErrorResult(invocationError)

  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ghc-harness-'))
  const stdoutPath = path.join(tempDirectory, 'stdout.log')
  const stderrPath = path.join(tempDirectory, 'stderr.log')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  try {
    let proc: Bun.Subprocess | undefined
    try {
      const stdoutFd = fs.openSync(stdoutPath, 'w')
      const stderrFd = fs.openSync(stderrPath, 'w')
      try {
        proc = Bun.spawn([executable, ...argv.slice(1)], {
          cwd: options.cwd,
          env: options.env ?? process.env,
          stdin: 'ignore',
          stdout: stdoutFd,
          stderr: stderrFd,
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
      }
      finally {
        fs.closeSync(stdoutFd)
        fs.closeSync(stderrFd)
      }
    }
    catch (error) {
      return setupErrorResult(`failed to launch ${argv[0]}: ${errorMessage(error)}`)
    }

    if (!proc)
      return setupErrorResult(`failed to launch ${argv[0]}`)

    const timedOut = await waitForExit(proc, timeoutMs)
    if (timedOut)
      await terminateTree(proc)

    const stdout = normalizeOutput(readTextFile(stdoutPath))
    let stderr = normalizeOutput(readTextFile(stderrPath))
    if (timedOut) {
      const message = `command timed out after ${timeoutMs}ms: ${argv[0]}`
      stderr = stderr.length > 0 ? `${stderr}\n${message}` : message
    }

    return { exitCode: proc.exitCode, stdout, stderr, timedOut }
  }
  finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true })
  }
}
