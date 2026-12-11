export type Status = 'PASS' | 'FAIL' | 'SKIP' | 'BOUNDARY'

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
  timeoutMs?: number
  run: (ctx: CheckContext) => Promise<CheckResult> | CheckResult
}

export interface ExecutedCheck {
  spec: CheckSpec
  status: Status
  detail: string
  ms: number
  lines: readonly string[]
}
