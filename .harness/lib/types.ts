export type Status = 'PASS' | 'FAIL' | 'SKIP' | 'BOUNDARY'

export const CI_GROUPS = [
  'lint',
  'typecheck',
  'test',
  'build',
  'node-current',
  'windows-bun-floor',
] as const

export type CiGroup = (typeof CI_GROUPS)[number]

export const EXEMPT_CI_JOBS = ['docker'] as const

export function isCiGroup(value: string): value is CiGroup {
  return (CI_GROUPS as readonly string[]).includes(value)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface CheckContext {
  root: string
}

export interface CheckResult {
  status: Status
  detail: string
  lines?: readonly string[]
}

export interface CheckSpec {
  id: string
  title: string
  groups: readonly string[]
  optional?: boolean
  run: (ctx: CheckContext) => Promise<CheckResult> | CheckResult
}

export interface ExecutedCheck {
  spec: CheckSpec
  status: Status
  detail: string
  ms: number
  lines: readonly string[]
}

export interface Verdict {
  checks: ExecutedCheck[]
  partial: string[]
  passed: number
  failed: number
  skipped: number
  ok: boolean
}
