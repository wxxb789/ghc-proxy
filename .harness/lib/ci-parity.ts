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

export interface ReleaseWorkflowInput {
  name: string
  yaml: string
}

export interface ReleaseParityOptions {
  groups: readonly string[]
}

const ALIAS_COMMAND = /^bun run (?:check|\.harness\/check\.ts)(?: --group ([a-z0-9-]+))?$/
const INSTALL_COMMAND = /^bun install(?: --frozen-lockfile)?$/
const WHITESPACE = /\s+/g
const CHECK_RESTATEMENTS = [
  /^(?:bun run )?(?:lint|lint:all|typecheck|test:coverage|test:ui|build|smoke:packaged|coverage:check)$/,
  /^bun test(?:\s|$)/,
  /^(?:bun run )?(?:check|\.harness\/check\.ts)(?:\s|$)/,
  /^node -e .*engines\.node/,
]

interface ParsedWorkflow {
  jobs: Record<string, unknown>
  jobIds: string[]
}

function normalizeCommand(command: string): string {
  return command.trim().replace(WHITESPACE, ' ')
}

function commandLines(run: string): string[] {
  return run
    .split('\n')
    .map(normalizeCommand)
    .filter(line => line.length > 0)
}

export function isAliasCommand(command: string): boolean {
  return ALIAS_COMMAND.test(normalizeCommand(command))
}

export function matchAliasGroup(command: string): string | undefined {
  return ALIAS_COMMAND.exec(normalizeCommand(command))?.[1]
}

export function isCheckRestatement(command: string): boolean {
  const normalized = normalizeCommand(command)
  return CHECK_RESTATEMENTS.some(pattern => pattern.test(normalized))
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

function parseWorkflow(yaml: string): ParsedWorkflow | undefined {
  try {
    const parsed: unknown = Bun.YAML.parse(yaml)
    if (!isRecord(parsed) || !isRecord(parsed.jobs))
      return undefined
    return { jobs: parsed.jobs, jobIds: Object.keys(parsed.jobs) }
  }
  catch {
    return undefined
  }
}

function jobHasAlias(job: Record<string, unknown>): boolean {
  if (!Array.isArray(job.steps))
    return false
  return job.steps.some(step =>
    isRecord(step)
    && typeof step.run === 'string'
    && commandLines(step.run).some(line => isAliasCommand(line)),
  )
}

function label(jobId: string, index: number, step: Record<string, unknown>): string {
  const name = typeof step.name === 'string' ? ` (${step.name})` : ''
  return `job ${jobId} step ${index + 1}${name}`
}

export function verifyCiParity(yaml: string, options: CiParityOptions): CiParityResult {
  const parsed = parseWorkflow(yaml)
  if (!parsed)
    return { ok: false, errors: ['workflow has no jobs mapping or is not valid YAML'], jobs: [], groups: [] }

  const expectedGroups = new Set(options.groups)
  const exemptJobs = new Set(options.exemptJobs)
  const seenGroups: string[] = []
  const errors: string[] = []

  for (const jobId of parsed.jobIds) {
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

      for (const command of commandLines(step.run)) {
        if (isAliasCommand(command)) {
          aliasCount += 1
          const group = matchAliasGroup(command)
          if (group === undefined) {
            errors.push(`${stepLabel} must pass --group in a CI job`)
            continue
          }
          aliasGroup = group
          seenGroups.push(group)
          continue
        }
        if (!INSTALL_COMMAND.test(command))
          errors.push(`${stepLabel} restates a check command: ${command}`)
      }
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
    if (!parsed.jobIds.includes(jobId))
      errors.push(`exempt job ${jobId} is missing from the workflow`)
  }

  return { ok: errors.length === 0, errors, jobs: parsed.jobIds, groups: seenGroups }
}

export function verifyReleaseParity(
  workflows: readonly ReleaseWorkflowInput[],
  options: ReleaseParityOptions,
): CiParityResult {
  const errors: string[] = []
  const jobs: string[] = []
  const groups: string[] = []
  const expectedGroups = new Set(options.groups)

  if (workflows.length === 0)
    errors.push('no release workflows found')

  for (const workflow of workflows) {
    const parsed = parseWorkflow(workflow.yaml)
    if (!parsed) {
      errors.push(`${workflow.name}: workflow has no jobs mapping or is not valid YAML`)
      continue
    }

    let aliasCount = 0
    for (const jobId of parsed.jobIds) {
      jobs.push(`${workflow.name}:${jobId}`)
      const job = parsed.jobs[jobId]
      if (!isRecord(job)) {
        errors.push(`${workflow.name} job ${jobId} must be a mapping`)
        continue
      }
      if (!isEnabledFlag(job['continue-on-error']))
        errors.push(`${workflow.name} job ${jobId} must not set continue-on-error`)
      if (isDisabledCondition(job.if))
        errors.push(`${workflow.name} job ${jobId} is disabled by if: ${String(job.if)}`)
      if (!Array.isArray(job.steps)) {
        errors.push(`${workflow.name} job ${jobId} has no steps`)
        continue
      }

      for (const [index, step] of job.steps.entries()) {
        if (!isRecord(step)) {
          errors.push(`${workflow.name} job ${jobId} step ${index + 1} must be a mapping`)
          continue
        }
        const stepLabel = `${workflow.name} ${label(jobId, index, step)}`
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

        for (const command of commandLines(step.run)) {
          if (isAliasCommand(command)) {
            aliasCount += 1
            const group = matchAliasGroup(command)
            if (group === undefined)
              continue
            if (!expectedGroups.has(group)) {
              errors.push(`${stepLabel} uses unknown group: ${group}`)
              continue
            }
            groups.push(group)
            continue
          }
          if (isCheckRestatement(command))
            errors.push(`${stepLabel} restates a check command: ${command}`)
        }
      }
    }

    if (aliasCount === 0)
      errors.push(`${workflow.name} must invoke the harness alias`)
  }

  return { ok: errors.length === 0, errors, jobs, groups }
}
