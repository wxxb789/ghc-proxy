import type { RunResult } from './process'
import type { CheckResult, CheckSpec, ExecutedCheck, Verdict } from './types'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeOutput } from './process'
import { CI_GROUPS } from './types'

export const MAX_CHECK_LINES = 25
export const MAX_TOTAL_FAILURE_LINES = 120
const MAX_DETAIL_LENGTH = 300
const MAX_LINE_LENGTH = 400
const CHECK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function canonicalizePath(value: string): string {
  return realpathSync.native(value)
}

export function resolveRepoRootFrom(metaUrl: string, levelsUp = 1): string {
  let directory = path.dirname(canonicalizePath(fileURLToPath(metaUrl)))
  for (let level = 0; level < levelsUp; level += 1)
    directory = path.dirname(directory)
  return directory
}

export function isDirectRun(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1)
    return false
  try {
    return canonicalizePath(fileURLToPath(metaUrl)) === canonicalizePath(argv1)
  }
  catch {
    return false
  }
}

export const REPO_ROOT = resolveRepoRootFrom(import.meta.url, 2)

export function failureLines(result: RunResult, options: { tail?: boolean } = {}): string[] {
  const lines = normalizeOutput(`${result.stdout}\n${result.stderr}`)
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.length > 0)
  return options.tail ? lines.slice(-MAX_CHECK_LINES) : lines.slice(0, MAX_CHECK_LINES)
}

export function commandResult(
  result: RunResult,
  passed: string,
  options: { tail?: boolean } = {},
): CheckResult {
  if (result.setupError)
    return { status: 'FAIL', detail: result.setupError }
  if (result.timedOut)
    return { status: 'FAIL', detail: 'command timed out', lines: failureLines(result, options) }
  if (result.exitCode === 0)
    return { status: 'PASS', detail: passed }
  return {
    status: 'FAIL',
    detail: `exit code ${result.exitCode ?? 'unknown'}`,
    lines: failureLines(result, options),
  }
}

export function selectChecks(checks: readonly CheckSpec[], group?: string): CheckSpec[] {
  return group === undefined ? [...checks] : checks.filter(spec => spec.groups.includes(group))
}

export function validateRegistry(checks: readonly CheckSpec[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const groups = new Set<string>(CI_GROUPS)

  for (const spec of checks) {
    if (!CHECK_ID.test(spec.id))
      errors.push(`check id must be kebab-case: ${spec.id}`)
    if (ids.has(spec.id))
      errors.push(`duplicate check id: ${spec.id}`)
    ids.add(spec.id)
    if (spec.groups.length === 0)
      errors.push(`check ${spec.id} has no groups`)
    for (const group of spec.groups) {
      if (!groups.has(group))
        errors.push(`check ${spec.id} uses unknown group: ${group}`)
    }
  }
  return errors
}

function oneLine(value: string, limit: number): string {
  const text = normalizeOutput(value).replaceAll('\n', ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text
}

export function finalize(executed: readonly ExecutedCheck[]): Verdict {
  const checks = executed.map(entry =>
    entry.spec.optional !== true && entry.status !== 'PASS'
      ? { ...entry, status: 'FAIL' as const }
      : entry,
  )
  const partial = checks
    .filter(entry => entry.status === 'SKIP' || entry.status === 'BOUNDARY')
    .map(entry => entry.spec.id)
  const passed = checks.filter(entry => entry.status === 'PASS').length
  const failed = checks.filter(entry => entry.status === 'FAIL').length
  const skipped = partial.length
  const executedCount = passed + failed
  return { checks, partial, passed, failed, skipped, ok: executedCount > 0 && failed === 0 }
}

export function gateLine(verdict: Verdict): string {
  if (!verdict.ok)
    return 'GATE: FAIL'
  if (verdict.partial.length > 0)
    return `GATE: PASS (partial: ${verdict.partial.join(', ')})`
  return 'GATE: PASS'
}

export function renderHuman(group: string | undefined, verdict: Verdict): string {
  const lines: string[] = [`== ghc-proxy harness${group ? ` (group: ${group})` : ''}`]

  if (verdict.checks.length === 0) {
    lines.push('FAIL  no checks executed (the selected group resolved to zero checks) [0.0s]')
  }
  else {
    let remaining = MAX_TOTAL_FAILURE_LINES
    for (const entry of verdict.checks) {
      const seconds = (entry.ms / 1000).toFixed(1)
      lines.push(`${entry.status}  ${entry.spec.title} (${oneLine(entry.detail, MAX_DETAIL_LENGTH)}) [${seconds}s]`)
      if (entry.status !== 'FAIL' || remaining === 0)
        continue
      const output = entry.lines.slice(0, remaining)
      for (const line of output)
        lines.push(`  ${oneLine(line, MAX_LINE_LENGTH)}`)
      remaining -= output.length
    }
    if (verdict.passed + verdict.failed === 0)
      lines.push('FAIL  no checks executed (all checks skipped or boundary) [0.0s]')
  }

  const timing = [...verdict.checks].sort((left, right) => right.ms - left.ms)
  lines.push('', 'Timing (slowest first):')
  for (const entry of timing)
    lines.push(`  ${(entry.ms / 1000).toFixed(1)}s  ${entry.spec.id}`)

  lines.push(`${verdict.passed} passed, ${verdict.failed} failed, ${verdict.skipped} skipped`)
  lines.push(gateLine(verdict))
  return lines.join('\n')
}

export function renderJson(verdict: Verdict): string {
  return JSON.stringify({
    schema_version: 1,
    ok: verdict.ok,
    partial: verdict.partial,
    checks: verdict.checks.map(entry => ({
      id: entry.spec.id,
      status: entry.status,
      detail: entry.detail,
      ms: entry.ms,
    })),
  })
}

export function renderList(checks: readonly CheckSpec[], groups: readonly string[]): string {
  const width = Math.max(4, ...checks.map(spec => spec.id.length)) + 2
  const rows = checks.map(spec =>
    `${spec.id.padEnd(width)}${spec.groups.join(', ')}${spec.optional === true ? ' (optional)' : ''}`,
  )
  return ['Checks:', ...rows, '', `Groups: ${groups.join(', ')}`].join('\n')
}
