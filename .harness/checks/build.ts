import type { CheckSpec } from '../lib/types'

import { resolveExecutable, runCommand } from '../lib/process'
import { failureLines } from '../lib/runner'
import { isRecord } from '../lib/types'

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

export const packageContentsCheck: CheckSpec = {
  id: 'package-contents',
  title: 'Verify the npm tarball excludes .harness',
  groups: ['build', 'node-current', 'windows-bun-floor'],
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
