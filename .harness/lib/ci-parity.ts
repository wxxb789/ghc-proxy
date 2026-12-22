import { isRecord } from './types'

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

const ALIAS_COMMAND = /^bun run (?:check|\.harness\/check\.ts)(?: --group ([a-z0-9-]+))?$/
const ALLOWED_SETUP_COMMANDS = [
  /^bun install(?: --frozen-lockfile)?$/,
  /^bun run \.harness\/lib\/install-gitleaks\.ts$/,
]
const WHITESPACE = /\s+/g
const CHECK_RESTATEMENTS = [
  /^(?:bun run )?(?:lint|lint:all|typecheck|test:coverage|test:ui|build|build:aot|smoke:packaged|smoke:aot|coverage:check)$/,
  /^bun test(?:\s|$)/,
  /^(?:bun run )?(?:check|\.harness\/check\.ts)(?:\s|$)/,
  /^node -e .*engines\.node/,
  /^gitleaks\b/,
]

function normalizeCommand(command: string): string {
  return command.trim().replace(WHITESPACE, ' ')
}

function commandLines(run: string): string[] {
  return run.split('\n').map(normalizeCommand).filter(Boolean)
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
  if (!normalized.startsWith('${{') || !normalized.endsWith('}}'))
    return false
  const body = normalized.slice(3, -2).replaceAll(' ', '')
  return body === 'false' || body === '!true' || body === '0'
}

function parseJobs(yaml: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = Bun.YAML.parse(yaml)
    return isRecord(parsed) && isRecord(parsed.jobs) ? parsed.jobs : undefined
  }
  catch {
    return undefined
  }
}

function inspectJobSteps(
  jobId: string,
  job: unknown,
  prefix: string,
  errors: string[],
  onCommand: (stepLabel: string, command: string) => void,
): boolean {
  const jobLabel = `${prefix}job ${jobId}`
  if (!isRecord(job)) {
    errors.push(`${jobLabel} must be a mapping`)
    return false
  }
  if (!isEnabledFlag(job['continue-on-error']))
    errors.push(`${jobLabel} must not set continue-on-error`)
  if (isDisabledCondition(job.if))
    errors.push(`${jobLabel} is disabled by if: ${String(job.if)}`)
  if (!Array.isArray(job.steps)) {
    errors.push(`${jobLabel} has no steps`)
    return false
  }

  for (const [index, step] of job.steps.entries()) {
    if (!isRecord(step)) {
      errors.push(`${jobLabel} step ${index + 1} must be a mapping`)
      continue
    }
    const stepLabel = `${jobLabel} step ${index + 1}${typeof step.name === 'string' ? ` (${step.name})` : ''}`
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
    for (const command of commandLines(step.run))
      onCommand(stepLabel, command)
  }
  return true
}

export function verifyCiParity(yaml: string, options: CiParityOptions): CiParityResult {
  const jobs = parseJobs(yaml)
  if (!jobs)
    return { ok: false, errors: ['workflow has no jobs mapping or is not valid YAML'], jobs: [], groups: [] }

  const jobIds = Object.keys(jobs)
  const expectedGroups = new Set(options.groups)
  const exemptJobs = new Set(options.exemptJobs)
  const seenGroups: string[] = []
  const errors: string[] = []

  for (const jobId of jobIds) {
    const job = jobs[jobId]
    if (exemptJobs.has(jobId)) {
      if (!isRecord(job))
        errors.push(`job ${jobId} must be a mapping`)
      else if (Array.isArray(job.steps) && job.steps.some(step => isRecord(step) && typeof step.run === 'string' && commandLines(step.run).some(isAliasCommand)))
        errors.push(`job ${jobId} is exempt and must not invoke the harness alias`)
      continue
    }

    if (!expectedGroups.has(jobId))
      errors.push(`unexpected non-exempt CI job: ${jobId}`)

    let aliasGroup: string | undefined
    let aliasCount = 0
    const inspected = inspectJobSteps(jobId, job, '', errors, (stepLabel, command) => {
      if (isAliasCommand(command)) {
        aliasCount += 1
        const group = matchAliasGroup(command)
        if (group === undefined) {
          errors.push(`${stepLabel} must pass --group in a CI job`)
          return
        }
        aliasGroup = group
        seenGroups.push(group)
      }
      else if (!ALLOWED_SETUP_COMMANDS.some(pattern => pattern.test(command))) {
        errors.push(`${stepLabel} restates a check command: ${command}`)
      }
    })

    if (!inspected)
      continue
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

export function verifyReleaseParity(
  workflows: readonly ReleaseWorkflowInput[],
  options: { groups: readonly string[] },
): CiParityResult {
  const errors: string[] = workflows.length === 0 ? ['no release workflows found'] : []
  const jobs: string[] = []
  const groups: string[] = []
  const expectedGroups = new Set(options.groups)

  for (const workflow of workflows) {
    const workflowJobs = parseJobs(workflow.yaml)
    if (!workflowJobs) {
      errors.push(`${workflow.name}: workflow has no jobs mapping or is not valid YAML`)
      continue
    }

    let aliasCount = 0
    for (const [jobId, job] of Object.entries(workflowJobs)) {
      jobs.push(`${workflow.name}:${jobId}`)
      inspectJobSteps(jobId, job, `${workflow.name} `, errors, (stepLabel, command) => {
        if (isAliasCommand(command)) {
          aliasCount += 1
          const group = matchAliasGroup(command)
          if (group === undefined)
            return
          if (!expectedGroups.has(group))
            errors.push(`${stepLabel} uses unknown group: ${group}`)
          else
            groups.push(group)
        }
        else if (isCheckRestatement(command)) {
          errors.push(`${stepLabel} restates a check command: ${command}`)
        }
      })
    }

    if (aliasCount === 0)
      errors.push(`${workflow.name} must invoke the harness alias`)
  }

  return { ok: errors.length === 0, errors, jobs, groups }
}
