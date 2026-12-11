import { isRecord } from './guards'

export interface CiParityOptions {
  groups: readonly string[]
  exemptJobs: readonly string[]
}

export interface CiParityResult {
  ok: boolean
  errors: string[]
  jobs: string[]
  groups: string[]
}

const ALIAS_COMMAND = /^(?:bun (?:run )?)?(?:check|\.harness\/check\.ts) --group ([a-z0-9-]+)$/
const INSTALL_COMMAND = /^bun install(?: --frozen-lockfile)?$/
const WHITESPACE = /\s+/g

function normalizeCommand(command: string): string {
  return command.trim().replace(WHITESPACE, ' ')
}

export function matchAliasCommand(command: string): string | undefined {
  return ALIAS_COMMAND.exec(normalizeCommand(command))?.[1]
}

function isEnabledFlag(value: unknown): boolean {
  return value === undefined || value === null || value === false || value === 'false'
}

export function isDisabledCondition(condition: unknown): boolean {
  if (condition === false)
    return true
  if (typeof condition !== 'string')
    return false
  const normalized = condition.trim().toLowerCase()
  if (normalized === 'false')
    return true
  const prefix = '${{'
  const suffix = '}}'
  if (!normalized.startsWith(prefix) || !normalized.endsWith(suffix))
    return false
  const body = normalized.slice(prefix.length, normalized.length - suffix.length).replaceAll(' ', '')
  return body === 'false' || body === '!true' || body === '0'
}

function jobHasAlias(job: Record<string, unknown>): boolean {
  if (!Array.isArray(job.steps))
    return false
  return job.steps.some(step =>
    isRecord(step)
    && typeof step.run === 'string'
    && matchAliasCommand(step.run) !== undefined,
  )
}

function label(jobId: string, index: number, step: Record<string, unknown>): string {
  const name = typeof step.name === 'string' ? ` (${step.name})` : ''
  return `job ${jobId} step ${index + 1}${name}`
}

export function verifyCiParity(yaml: string, options: CiParityOptions): CiParityResult {
  let parsed: unknown
  try {
    parsed = Bun.YAML.parse(yaml)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, errors: [`workflow is not valid YAML: ${message}`], jobs: [], groups: [] }
  }

  if (!isRecord(parsed) || !isRecord(parsed.jobs))
    return { ok: false, errors: ['workflow has no jobs mapping'], jobs: [], groups: [] }

  const jobIds = Object.keys(parsed.jobs)
  const expectedGroups = new Set(options.groups)
  const exemptJobs = new Set(options.exemptJobs)
  const seenGroups: string[] = []
  const errors: string[] = []

  for (const jobId of jobIds) {
    const job = parsed.jobs[jobId]
    if (!isRecord(job)) {
      errors.push(`job ${jobId} must be a mapping`)
      continue
    }

    if (exemptJobs.has(jobId)) {
      if (jobHasAlias(job))
        errors.push(`job ${jobId} is exempt and must not invoke the harness alias`)
      continue
    }

    if (!expectedGroups.has(jobId))
      errors.push(`unexpected non-exempt CI job: ${jobId}`)
    if (!isEnabledFlag(job['continue-on-error']))
      errors.push(`job ${jobId} must not set continue-on-error`)
    if (isDisabledCondition(job.if))
      errors.push(`job ${jobId} is disabled by if: ${String(job.if)}`)
    if (!Array.isArray(job.steps)) {
      errors.push(`job ${jobId} has no steps`)
      continue
    }

    let aliasGroup: string | undefined
    let aliasCount = 0
    for (const [index, step] of job.steps.entries()) {
      if (!isRecord(step)) {
        errors.push(`job ${jobId} step ${index + 1} must be a mapping`)
        continue
      }
      const stepLabel = label(jobId, index, step)
      if (!isEnabledFlag(step['continue-on-error']))
        errors.push(`${stepLabel} must not set continue-on-error`)
      if (isDisabledCondition(step.if))
        errors.push(`${stepLabel} is disabled by if: ${String(step.if)}`)
      if (step.run === undefined)
        continue
      if (typeof step.run !== 'string') {
        errors.push(`${stepLabel} run must be a string`)
        continue
      }

      const command = normalizeCommand(step.run)
      const group = matchAliasCommand(command)
      if (group !== undefined) {
        aliasCount += 1
        aliasGroup = group
        seenGroups.push(group)
        continue
      }
      if (!INSTALL_COMMAND.test(command))
        errors.push(`${stepLabel} restates a check command: ${command}`)
    }

    if (aliasCount !== 1)
      errors.push(`job ${jobId} must invoke the harness alias exactly once, found ${aliasCount}`)
    if (aliasGroup !== undefined && aliasGroup !== jobId)
      errors.push(`job ${jobId} invokes --group ${aliasGroup}; expected --group ${jobId}`)
  }

  for (const group of options.groups) {
    const count = seenGroups.filter(seen => seen === group).length
    if (count === 0)
      errors.push(`CI group ${group} is not wired into any job`)
    else if (count > 1)
      errors.push(`CI group ${group} is wired into ${count} jobs`)
  }

  for (const jobId of options.exemptJobs) {
    if (!jobIds.includes(jobId))
      errors.push(`exempt job ${jobId} is missing from the workflow`)
  }

  return { ok: errors.length === 0, errors, jobs: jobIds, groups: seenGroups }
}
