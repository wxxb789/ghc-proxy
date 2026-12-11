import type { RunResult } from './process'
import type { CheckResult } from './types'
import { normalizeOutput } from './process'

export const MAX_CHECK_LINES = 25

export interface CommandResultOptions {
  tail?: boolean
}

export function failureLines(result: RunResult, options: CommandResultOptions = {}): string[] {
  const lines = normalizeOutput(`${result.stdout}\n${result.stderr}`)
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.length > 0)
  return options.tail ? lines.slice(-MAX_CHECK_LINES) : lines.slice(0, MAX_CHECK_LINES)
}

export function commandResult(
  result: RunResult,
  passed: string,
  options: CommandResultOptions = {},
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
