import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const DEFAULT_TIMEOUT_MS = 300_000
const MAX_OUTPUT_BYTES = 1024 * 1024
const BATCH_METACHARACTERS = /[&|<>^%!"()\r\n\0]/
const BATCH_EXTENSION = /\.(?:cmd|bat)$/i
const CMD_TOKEN_SEPARATOR = /[\s,;=]/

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
  env?: NodeJS.ProcessEnv
  cwd?: string
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function normalizeOutput(text: string): string {
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

export function hasBatchMetacharacters(args: readonly string[]): boolean {
  return args.some(arg => BATCH_METACHARACTERS.test(arg))
}

export function validateInvocation(
  executable: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === 'win32' && BATCH_EXTENSION.test(executable)) {
    if (BATCH_METACHARACTERS.test(executable))
      return `refusing shell metacharacters in Windows batch shim path ${executable}`
    if (hasBatchMetacharacters(args))
      return `refusing shell metacharacters for Windows batch shim ${executable}`
  }
  return undefined
}

function resolveEnvPath(env: NodeJS.ProcessEnv): string {
  let raw = env.PATH
  if (raw === undefined) {
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === 'PATH' && value !== undefined)
        raw = value
    }
  }
  if (!raw)
    return ''
  const sep = process.platform === 'win32' ? ';' : ':'
  return raw.split(sep).map((entry) => {
    const trimmed = entry.trim()
    return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed
  }).filter(Boolean).join(sep)
}

export function resolveExecutable(name: string, options: ResolveOptions = {}): string | undefined {
  if (!path.isAbsolute(name) && (name.includes('/') || name.includes('\\')) && !options.cwd)
    return undefined

  return Bun.which(name, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { PATH: resolveEnvPath(options.env) } : {}),
  }) ?? undefined
}

export function buildSpawnArgs(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { argv: string[], verbatim: boolean } {
  if (platform === 'win32' && BATCH_EXTENSION.test(executable)) {
    const comspec = env.ComSpec || env.COMSPEC || Bun.which('cmd.exe') || 'cmd.exe'
    const quote = (value: string) => (value.length === 0 || CMD_TOKEN_SEPARATOR.test(value) ? `"${value}"` : value)
    return { argv: [comspec, '/d', '/s', '/c', `"${[executable, ...args].map(quote).join(' ')}"`], verbatim: true }
  }
  return { argv: [executable, ...args], verbatim: false }
}

function raceTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  const { promise: timed, resolve } = Promise.withResolvers<T>()
  const timer = setTimeout(resolve, timeoutMs, fallback)
  return Promise.race([promise, timed]).finally(() => clearTimeout(timer))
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
      catch {}
    }
    try {
      proc.kill()
    }
    catch {}
  }
  else {
    try {
      process.kill(-proc.pid, 'SIGKILL')
    }
    catch {
      try {
        proc.kill()
      }
      catch {}
    }
  }
  await raceTimeout(proc.exited.then(() => undefined), 5_000, undefined)
}

export async function runCommand(argv: readonly string[], options: RunOptions): Promise<RunResult> {
  const fail = (message: string): RunResult => ({ exitCode: null, stdout: '', stderr: message, timedOut: false, setupError: message })
  if (argv.length === 0)
    return fail('empty command')

  const executable = resolveExecutable(argv[0], { cwd: options.cwd, env: options.env })
  if (!executable)
    return fail(`executable not found on PATH: ${argv[0]}`)

  const args = argv.slice(1)
  const invocationError = validateInvocation(executable, args)
  if (invocationError)
    return fail(invocationError)

  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ghc-harness-'))
  const stdoutPath = path.join(tempDirectory, 'stdout.log')
  const stderrPath = path.join(tempDirectory, 'stderr.log')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const env = options.env ?? process.env

  try {
    let proc: Bun.Subprocess
    try {
      const { argv: commandArgv, verbatim } = buildSpawnArgs(executable, args, env)
      proc = Bun.spawn(commandArgv, {
        cwd: options.cwd,
        env,
        stdin: 'ignore',
        stdout: Bun.file(stdoutPath),
        stderr: Bun.file(stderrPath),
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        detached: process.platform !== 'win32',
      })
    }
    catch (error) {
      return fail(`failed to launch ${argv[0]}: ${errorMessage(error)}`)
    }

    const timedOut = await raceTimeout(proc.exited.then(() => false), timeoutMs, true)
    if (timedOut)
      await terminateTree(proc)

    const readText = (file: string) => Bun.file(file).slice(0, MAX_OUTPUT_BYTES).text().catch(() => '')
    const [rawStdout, rawStderr] = await Promise.all([readText(stdoutPath), readText(stderrPath)])
    const stdout = normalizeOutput(rawStdout)
    let stderr = normalizeOutput(rawStderr)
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
