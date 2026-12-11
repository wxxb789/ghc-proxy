import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { isDirectRun } from './runner'

export const GITLEAKS_VERSION = '8.30.1'
const BASE_URL = `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}`

export const GITLEAKS_ARCHIVES: Record<string, { archive: string, sha256: string }> = {
  x64: {
    archive: `gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`,
    sha256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
  },
  arm64: {
    archive: `gitleaks_${GITLEAKS_VERSION}_linux_arm64.tar.gz`,
    sha256: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080',
  },
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

export function readVersion(binary: string): string {
  if (!fs.existsSync(binary))
    return ''
  try {
    const probe = Bun.spawnSync([binary, 'version'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      windowsHide: true,
    })
    return probe.exitCode === 0 ? new TextDecoder().decode(probe.stdout).trim() : ''
  }
  catch {
    return ''
  }
}

export function verifySha256(bytes: Uint8Array, expectedSha256: string): { ok: true } | { ok: false, actual: string } {
  const actual = crypto.createHash('sha256').update(bytes).digest('hex')
  return actual === expectedSha256 ? { ok: true } : { ok: false, actual }
}

async function main(): Promise<void> {
  if (process.platform !== 'linux')
    fail('Gitleaks CI setup supports Linux runners only')

  const spec = GITLEAKS_ARCHIVES[process.arch]
  if (!spec)
    fail(`Unsupported runner architecture for gitleaks: ${process.arch}`)

  const runnerTemp = process.env.RUNNER_TEMP || os.tmpdir()
  const githubPath = process.env.GITHUB_PATH
  if (!githubPath)
    fail('GITHUB_PATH is required')

  const destination = path.join(runnerTemp, `ghc-proxy-gitleaks-${GITLEAKS_VERSION}`)
  const binary = path.join(destination, 'gitleaks')
  fs.mkdirSync(destination, { recursive: true })

  if (readVersion(binary) !== GITLEAKS_VERSION) {
    const response = await fetch(`${BASE_URL}/${spec.archive}`)
    if (!response.ok)
      fail(`Failed to download ${spec.archive}: HTTP ${response.status}`)

    const bytes = new Uint8Array(await response.arrayBuffer())
    const check = verifySha256(bytes, spec.sha256)
    if (!check.ok)
      fail(`SHA-256 mismatch for ${spec.archive}: expected ${spec.sha256}, got ${check.actual}`)

    const archivePath = path.join(destination, spec.archive)
    await Bun.write(archivePath, bytes)
    const extract = Bun.spawnSync(['tar', '--extract', '--gzip', '--file', archivePath, '--directory', destination, 'gitleaks'], {
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if (extract.exitCode !== 0)
      fail(`tar failed with exit code ${extract.exitCode}`)
    fs.chmodSync(binary, 0o755)
  }

  if (readVersion(binary) !== GITLEAKS_VERSION)
    fail('Gitleaks setup produced the wrong version')

  fs.appendFileSync(githubPath, `${destination}\n`)
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  void main().catch((error: unknown) => {
    fail(error instanceof Error ? error.message : String(error))
  })
}
