// Verifies the Windows AOT standalone executable runs completely standalone
// (without Bun or Node on PATH, without node_modules, and with isolated user
// data directories), passes every tokenizer + runtime selfcheck probe, and
// reports the expected version/runtime/mode metadata in `debug --json`.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { AOT_OUTPUT_DIR, resolveAotBuildMetadata } from '../build-aot'
import { decodeOutput, tryParseJsonOrUndefined } from '../lib/cli-exec'

const SHA256_LINE_PREFIX_RE = /^[a-f0-9]{64}\s{2}/

const EXPECTED_TOKENIZER_PROBES = [
  'o200k_base',
  'cl100k_base',
  'p50k_base',
  'p50k_edit',
  'r50k_base',
]

const EXPECTED_RUNTIME_PROBES = [
  'http-error-response-contract',
  'connection-error-classification',
  'response-body-cancellation',
  'response-commit-boundary',
  'caller-cancellation',
  'protocol-payload-contract',
  'credential-store-migration-contract',
  'dashboard-bundle-contract',
  'dashboard-node-listener-boundary',
  'account-hostname-routing',
  'legacy-single-account-routing-migration',
  'dashboard-node-quota-projection',
  'responses-chat-completions-bridge',
  'http-error-transport-contract',
  'server-lifecycle-contract',
]

interface SelfcheckReport {
  ok?: boolean
  probes?: Array<{ encoding: string, ok: boolean, error?: string }>
  runtimeProbes?: Array<{ name: string, ok: boolean, error?: string }>
  failedCount?: number
}

interface DebugReport {
  version?: string
  runtime?: {
    name?: string
    version?: string
    platform?: string
    arch?: string
    mode?: string
  }
  paths?: {
    CREDENTIALS_PATH?: string
    CONFIG_MIGRATION_BACKUP_PATH?: string
  }
  tokenExists?: boolean
  credentialMigrationPending?: boolean
}

function buildIsolatedWindowsEnv(rootDir: string): NodeJS.ProcessEnv {
  const dirs = {
    home: path.join(rootDir, 'home'),
    data: path.join(rootDir, 'data'),
    config: path.join(rootDir, 'config'),
    temp: path.join(rootDir, 'temp'),
    bin: path.join(rootDir, 'empty-bin'),
  }
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows'
  const comSpec = process.env.ComSpec ?? process.env.COMSPEC ?? path.join(systemRoot, 'System32', 'cmd.exe')
  const homeDrive = path.parse(dirs.home).root.slice(0, -1)

  // Minimal Windows environment with NO Bun, Node, or developer preload hooks on PATH.
  return {
    SystemRoot: systemRoot,
    SYSTEMROOT: systemRoot,
    ComSpec: comSpec,
    COMSPEC: comSpec,
    PATH: dirs.bin,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    HOMEDRIVE: homeDrive,
    HOMEPATH: dirs.home.slice(homeDrive.length),
    APPDATA: path.join(dirs.data, 'Roaming'),
    LOCALAPPDATA: path.join(dirs.data, 'Local'),
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    TMP: dirs.temp,
    TEMP: dirs.temp,
    TMPDIR: dirs.temp,
  }
}

function runExe(exePath: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return Bun.spawnSync([exePath, ...args], {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

function missingProbeNames(expected: readonly string[], actual: readonly string[]): string[] {
  const seen = new Set(actual)
  return expected.filter(name => !seen.has(name))
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error(`Windows AOT smoke test must run on Windows; current platform is ${process.platform}.`)
  }

  const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
  const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }
  const metadata = resolveAotBuildMetadata(pkg.version, process.arch)
  const builtExePath = path.join(repoRoot, AOT_OUTPUT_DIR, metadata.assetName)
  const checksumPath = path.join(repoRoot, AOT_OUTPUT_DIR, metadata.checksumName)

  await fs.access(builtExePath)
  const checksumText = (await fs.readFile(checksumPath, 'utf8')).trim()
  if (!checksumText.endsWith(`  ${metadata.assetName}`) || !SHA256_LINE_PREFIX_RE.test(checksumText)) {
    throw new Error(`Malformed SHA-256 checksum manifest at ${checksumPath}: ${checksumText}`)
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ghc-proxy-aot-smoke-'))
  try {
    const installDir = path.join(tempDir, 'install')
    await Promise.all([
      fs.mkdir(installDir, { recursive: true }),
      fs.mkdir(path.join(tempDir, 'home'), { recursive: true }),
      fs.mkdir(path.join(tempDir, 'data', 'Roaming'), { recursive: true }),
      fs.mkdir(path.join(tempDir, 'data', 'Local'), { recursive: true }),
      fs.mkdir(path.join(tempDir, 'config'), { recursive: true }),
      fs.mkdir(path.join(tempDir, 'temp'), { recursive: true }),
      fs.mkdir(path.join(tempDir, 'empty-bin'), { recursive: true }),
    ])

    // Copy the standalone exe to an isolated directory outside the repository so
    // it cannot accidentally resolve anything from the repo's node_modules.
    const isolatedExePath = path.join(installDir, 'ghc-proxy.exe')
    await fs.copyFile(builtExePath, isolatedExePath)
    const env = buildIsolatedWindowsEnv(tempDir)

    // 1. --help check
    const helpResult = runExe(isolatedExePath, ['--help'], installDir, env)
    const helpText = `${decodeOutput(helpResult.stdout)}\n${decodeOutput(helpResult.stderr)}`
    if (helpResult.exitCode !== 0 || !helpText.includes('ghc-proxy')) {
      throw new Error(`AOT executable --help failed (exit ${helpResult.exitCode}):\n${helpText}`)
    }

    // 2. debug --json check
    const debugResult = runExe(isolatedExePath, ['debug', '--json'], installDir, env)
    const debugStdout = decodeOutput(debugResult.stdout)
    const debugReport = tryParseJsonOrUndefined<DebugReport>(debugStdout)
    if (
      debugResult.exitCode !== 0
      || debugReport?.version !== pkg.version
      || debugReport.runtime?.name !== 'bun'
      || debugReport.runtime?.mode !== 'aot'
      || debugReport.runtime?.platform !== 'win32'
      || debugReport.runtime?.arch !== metadata.arch
      || typeof debugReport.tokenExists !== 'boolean'
      || typeof debugReport.credentialMigrationPending !== 'boolean'
      || !debugReport.paths?.CREDENTIALS_PATH?.endsWith('credentials.json')
    ) {
      throw new Error(
        `AOT executable debug --json contract failed (exit ${debugResult.exitCode}):\n`
        + `stdout:\n${debugStdout}\nstderr:\n${decodeOutput(debugResult.stderr)}`,
      )
    }

    // 3. selfcheck --json check (all tokenizer + runtime probes)
    const selfcheckResult = runExe(isolatedExePath, ['selfcheck', '--json'], installDir, env)
    const selfcheckStdout = decodeOutput(selfcheckResult.stdout)
    const selfcheckReport = tryParseJsonOrUndefined<SelfcheckReport>(selfcheckStdout)
    if (!selfcheckReport) {
      throw new Error(
        `AOT executable selfcheck --json emitted unparseable JSON (exit ${selfcheckResult.exitCode}):\n`
        + `stdout:\n${selfcheckStdout}\nstderr:\n${decodeOutput(selfcheckResult.stderr)}`,
      )
    }
    const tokenizerProbes = selfcheckReport.probes ?? []
    const runtimeProbes = selfcheckReport.runtimeProbes ?? []
    const failures = [
      ...tokenizerProbes.filter(p => !p.ok).map(p => `${p.encoding}: ${p.error ?? 'unknown error'}`),
      ...runtimeProbes.filter(p => !p.ok).map(p => `${p.name}: ${p.error ?? 'unknown error'}`),
    ]
    const missing = [
      ...missingProbeNames(EXPECTED_TOKENIZER_PROBES, tokenizerProbes.map(p => p.encoding)),
      ...missingProbeNames(EXPECTED_RUNTIME_PROBES, runtimeProbes.map(p => p.name)),
    ]
    if (selfcheckResult.exitCode !== 0 || !selfcheckReport.ok || selfcheckReport.failedCount !== 0 || failures.length > 0 || missing.length > 0) {
      const detail = [...failures.map(f => `  - ${f}`), ...missing.map(m => `  - missing probe: ${m}`)].join('\n')
      throw new Error(
        `AOT executable selfcheck reported failures (exit ${selfcheckResult.exitCode}):\n${detail}`,
      )
    }

    const totalProbes = EXPECTED_TOKENIZER_PROBES.length + EXPECTED_RUNTIME_PROBES.length
    console.log(`Windows AOT smoke test passed for ${metadata.assetName} v${pkg.version}. (${totalProbes} tokenizer/runtime probes plus debug contract passed standalone without Bun or Node on PATH)`)
  }
  finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

await main()
