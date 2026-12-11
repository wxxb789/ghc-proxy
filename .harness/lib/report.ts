import type { CheckSpec, ExecutedCheck } from './types'
import { normalizeOutput } from './process'

export const MAX_TOTAL_FAILURE_LINES = 120
const MAX_DETAIL_LENGTH = 300
const MAX_LINE_LENGTH = 400

export interface Verdict {
  checks: ExecutedCheck[]
  partial: string[]
  failed: number
  skipped: number
  ok: boolean
}

function oneLine(value: string, limit: number): string {
  const text = normalizeOutput(value).replaceAll('\n', ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text
}

export function finalize(executed: readonly ExecutedCheck[]): Verdict {
  const checks = executed.map((entry): ExecutedCheck => {
    if (entry.spec.optional !== true && entry.status !== 'PASS')
      return { ...entry, status: 'FAIL' }
    return entry
  })
  const partial = checks
    .filter(entry => entry.status === 'SKIP' || entry.status === 'BOUNDARY')
    .map(entry => entry.spec.id)
  const failed = checks.filter(entry => entry.status === 'FAIL').length
  const skipped = checks.filter(entry => entry.status === 'SKIP' || entry.status === 'BOUNDARY').length
  return { checks, partial, failed, skipped, ok: checks.length > 0 && failed === 0 }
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
  }

  const timing = [...verdict.checks].sort((left, right) => right.ms - left.ms)
  lines.push('', 'Timing (slowest first):')
  for (const entry of timing)
    lines.push(`  ${(entry.ms / 1000).toFixed(1)}s  ${entry.spec.id}`)

  const passed = verdict.checks.filter(entry => entry.status === 'PASS').length
  lines.push(`${passed} passed, ${verdict.failed} failed, ${verdict.skipped} skipped`)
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
  const rows = checks.map((spec) => {
    const optional = spec.optional === true ? ' (optional)' : ''
    return `${spec.id.padEnd(width)}${spec.groups.join(', ')}${optional}`
  })
  return ['Checks:', ...rows, '', `Groups: ${groups.join(', ')}`].join('\n')
}
