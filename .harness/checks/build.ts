import type { CheckSpec } from '../lib/types'

import process from 'node:process'
import { isRecord } from '../lib/guards'
import { resolveExecutable, runCommand } from '../lib/process'
import { commandResult, failureLines } from '../lib/result'

export function packagedFiles(output: string): string[] | undefined {
  try {
    const value: unknown = JSON.parse(output.trim())
    const entries = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : []
    const files: string[] = []
    for (const entry of entries) {
      if (!isRecord(entry) || !Array.isArray(entry.files))
        continue
      for (const file of entry.files) {
        if (isRecord(file) && typeof file.path === 'string')
          files.push(file.path)
      }
    }
    return files
  }
  catch {
    return undefined
  }
}

export function harnessEntries(files: readonly string[]): string[] {
  return files.filter(file => file === '.harness' || file.startsWith('.harness/'))
}

export const buildCheck: CheckSpec = {
  id: 'build',
  title: 'Build the Dashboard UI, bundle, and Windows helper',
  groups: ['build', 'node-current', 'windows-bun-floor'],
  timeoutMs: 900_000,
  async run(ctx) {
    const result = await runCommand([process.execPath, 'run', 'build'], {
      cwd: ctx.root,
      timeoutMs: 900_000,
    })
    return commandResult(result, 'Dashboard UI, tsdown, and msc-auth build passed', { tail: true })
  },
}

export const packageContentsCheck: CheckSpec = {
  id: 'package-contents',
  title: 'Verify the npm tarball excludes .harness',
  groups: ['build', 'node-current', 'windows-bun-floor'],
  timeoutMs: 120_000,
  async run(ctx) {
    const npm = resolveExecutable('npm')
    if (!npm)
      return { status: 'SKIP', detail: 'npm is not on PATH' }

    const result = await runCommand(
      [npm, 'pack', '--dry-run', '--json', '--ignore-scripts', '--silent'],
      { cwd: ctx.root, timeoutMs: 120_000 },
    )
    if (result.setupError)
      return { status: 'SKIP', detail: result.setupError }
    if (result.timedOut)
      return { status: 'FAIL', detail: 'npm pack --dry-run timed out', lines: failureLines(result, { tail: true }) }
    if (result.exitCode !== 0)
      return { status: 'FAIL', detail: `npm pack --dry-run exited ${result.exitCode ?? 'unknown'}`, lines: failureLines(result, { tail: true }) }

    const files = packagedFiles(result.stdout)
    if (!files)
      return { status: 'FAIL', detail: 'cannot parse npm pack --dry-run JSON', lines: failureLines(result) }
    if (files.length === 0)
      return { status: 'FAIL', detail: 'npm pack --dry-run listed no files' }

    const harness = harnessEntries(files)
    if (harness.length > 0)
      return { status: 'FAIL', detail: `npm tarball contains ${harness.length} .harness entries`, lines: harness }

    return { status: 'PASS', detail: `${files.length} packaged files, no .harness entries` }
  },
}

export const packagedSmokeCheck: CheckSpec = {
  id: 'packaged-smoke',
  title: 'Selfcheck the packaged CLI under Bun and Node',
  groups: ['build', 'node-current', 'windows-bun-floor'],
  timeoutMs: 900_000,
  async run(ctx) {
    const result = await runCommand([process.execPath, 'run', 'smoke:packaged'], {
      cwd: ctx.root,
      timeoutMs: 900_000,
    })
    return commandResult(result, 'Packaged CLI selfcheck passed under Bun and Node', { tail: true })
  },
}
