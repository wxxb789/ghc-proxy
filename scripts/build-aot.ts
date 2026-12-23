// Builds the standalone Windows AOT executable using Bun 1.5+'s `bun compile`.
// Must run on Windows after `bun run build:ui` has generated the embedded UI.
// Outputs the executable and SHA-256 checksum manifest into `dist/aot/` (never
// included in the npm tarball because package.json `files` only ships `dist/**/*.mjs`).
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { decodeOutput } from './lib/cli-exec'

export const AOT_OUTPUT_DIR = path.join('dist', 'aot')

export interface AotBuildMetadata {
  version: string
  windowsVersion: string
  arch: 'x64' | 'arm64'
  assetName: string
  checksumName: string
}

/**
 * Formats a semver string (e.g. `0.13.4` or `0.13.4-beta.1`) into the 4-part
 * numeric Windows PE file version (`0.13.4.0`) expected by `--windows-version`.
 */
export function toWindowsFileVersion(version: string): string {
  const core = version.split('-', 1)[0]?.split('+', 1)[0] ?? ''
  const parts = core.split('.').map(part => Number.parseInt(part, 10))
  if (parts.length < 3 || parts.slice(0, 3).some(part => !Number.isInteger(part) || part < 0 || part > 65535)) {
    throw new Error(`Invalid package version for Windows AOT metadata: ${JSON.stringify(version)}`)
  }
  const fourth = parts[3] !== undefined && Number.isInteger(parts[3]) && parts[3] >= 0 && parts[3] <= 65535
    ? parts[3]
    : 0
  return `${parts[0]}.${parts[1]}.${parts[2]}.${fourth}`
}

export function resolveWindowsArch(arch: string): 'x64' | 'arm64' {
  if (arch === 'x64' || arch === 'arm64')
    return arch
  throw new Error(`Windows AOT build supports only x64 and arm64 hosts; current arch is ${arch}.`)
}

export function resolveAotBuildMetadata(version: string, arch: string): AotBuildMetadata {
  const resolvedArch = resolveWindowsArch(arch)
  const assetName = `ghc-proxy-windows-${resolvedArch}.exe`
  return {
    version,
    windowsVersion: toWindowsFileVersion(version),
    arch: resolvedArch,
    assetName,
    checksumName: `${assetName}.sha256`,
  }
}

export function formatSha256Line(digestHex: string, filename: string): string {
  return `${digestHex.toLowerCase()}  ${filename}\n`
}

export function buildCompileArgs(options: {
  entrypoint: string
  outfile: string
  metadata: AotBuildMetadata
  providerDefaultsB64?: string
}): string[] {
  return [
    process.execPath,
    'compile',
    '--production',
    '--outfile',
    options.outfile,
    '--define',
    `__GHC_PROXY_VERSION__=${JSON.stringify(options.metadata.version)}`,
    '--define',
    '__GHC_PROXY_BUILD_MODE__="aot"',
    ...(options.providerDefaultsB64 !== undefined
      ? ['--define', `__GHC_PROVIDER_DEFAULTS_B64__=${JSON.stringify(options.providerDefaultsB64)}`]
      : []),
    '--windows-title',
    'ghc-proxy',
    '--windows-publisher',
    'wxxb789',
    '--windows-version',
    options.metadata.windowsVersion,
    '--windows-description',
    'GitHub Copilot to OpenAI/Anthropic API proxy',
    options.entrypoint,
  ]
}

async function computeSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  const bytes = await fs.readFile(filePath)
  hash.update(bytes)
  return hash.digest('hex')
}

async function buildAotExecutable(repoRoot: string): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error(`Windows AOT compilation must run on Windows (bun compile does not cross-compile); current platform is ${process.platform}.`)
  }
  if (!process.versions.bun) {
    throw new Error('Windows AOT compilation requires Bun >= 1.5.0.')
  }

  const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }
  const metadata = resolveAotBuildMetadata(pkg.version, process.arch)

  const embeddedUiPath = path.join(repoRoot, 'src', 'slices', 'dashboard', 'embedded-ui.generated.ts')
  try {
    await fs.access(embeddedUiPath)
  }
  catch {
    throw new Error('Embedded Dashboard UI is missing. Run `bun run build:ui` before building the Windows AOT executable.')
  }

  const outDir = path.join(repoRoot, AOT_OUTPUT_DIR)
  await fs.mkdir(outDir, { recursive: true })
  const outfile = path.join(outDir, metadata.assetName)
  const checksumFile = path.join(outDir, metadata.checksumName)
  const providerDefaultsB64 = (await fs.readFile(path.join(repoRoot, 'src', 'lib', 'provider-defaults.bin'), 'utf8')).trim()

  const args = buildCompileArgs({
    entrypoint: path.join(repoRoot, 'src', 'main.ts'),
    outfile,
    metadata,
    providerDefaultsB64,
  })

  // Strip BUN_OPTIONS so ambient developer preload hooks cannot interfere with
  // the compiler or leak into build verification.
  const env = { ...process.env }
  delete env.BUN_OPTIONS

  const result = Bun.spawnSync(args, {
    cwd: repoRoot,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  if (result.exitCode !== 0) {
    const output = `${decodeOutput(result.stdout)}\n${decodeOutput(result.stderr)}`.trim()
    throw new Error(
      `bun compile failed with exit code ${result.exitCode}:\n${output}`,
    )
  }

  const stat = await fs.stat(outfile)
  const sha256 = await computeSha256(outfile)
  await fs.writeFile(checksumFile, formatSha256Line(sha256, metadata.assetName), 'utf8')

  const sizeMb = (stat.size / (1024 * 1024)).toFixed(1)
  console.log(`Built Windows AOT executable: ${path.relative(repoRoot, outfile)} (${sizeMb} MB)`)
  console.log(`SHA-256 (${metadata.checksumName}): ${sha256}`)
}

const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url))
  await buildAotExecutable(repoRoot)
}
