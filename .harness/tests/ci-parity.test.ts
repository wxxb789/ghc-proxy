import type { CiParityResult } from '../lib/ci-parity'
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, test } from 'bun:test'
import { verifyCiParity, verifyReleaseParity } from '../lib/ci-parity'
import { CI_GROUPS, EXEMPT_CI_JOBS } from '../lib/groups'
import { REPO_ROOT } from '../lib/paths'

const WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml')
const WORKFLOW_DIRECTORY = path.join(REPO_ROOT, '.github', 'workflows')
const RELEASE_WORKFLOWS = ['release.yml', 'release-docker.yml', 'release-npm.yml']
const DISABLED_EXPRESSION = '$' + '{{ false }}'

interface MutableJob {
  'continue-on-error'?: unknown
  'if'?: unknown
  'steps'?: Array<Record<string, unknown>>
  [key: string]: unknown
}

function parseDocument(yaml: string): Record<string, unknown> {
  const parsed: unknown = Bun.YAML.parse(yaml)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('workflow is not a mapping')
  return parsed as Record<string, unknown>
}

function loadWorkflow(): Record<string, unknown> {
  return parseDocument(fs.readFileSync(WORKFLOW_PATH, 'utf8'))
}

function loadReleaseWorkflows() {
  return RELEASE_WORKFLOWS.map(name => ({
    name,
    yaml: fs.readFileSync(path.join(WORKFLOW_DIRECTORY, name), 'utf8'),
  }))
}

function jobsOf(document: Record<string, unknown>): Record<string, MutableJob> {
  const jobs = document.jobs
  if (typeof jobs !== 'object' || jobs === null || Array.isArray(jobs))
    throw new Error('workflow has no jobs mapping')
  return jobs as Record<string, MutableJob>
}

function job(jobs: Record<string, MutableJob>, id: string): MutableJob {
  const value = jobs[id]
  if (!value)
    throw new Error(`ci.yml has no job ${id}`)
  return value
}

function stepsOf(jobs: Record<string, MutableJob>, id: string): Array<Record<string, unknown>> {
  const steps = job(jobs, id).steps
  if (!steps)
    throw new Error(`job ${id} has no steps`)
  return steps
}

function aliasStep(jobs: Record<string, MutableJob>, id: string): Record<string, unknown> {
  const step = stepsOf(jobs, id).find(candidate =>
    typeof candidate.run === 'string' && candidate.run.includes(`--group ${id}`),
  )
  if (!step)
    throw new Error(`job ${id} has no harness alias step`)
  return step
}

function verify(document: Record<string, unknown>): CiParityResult {
  return verifyCiParity(Bun.YAML.stringify(document), {
    groups: CI_GROUPS,
    exemptJobs: EXEMPT_CI_JOBS,
  })
}

function mutation(change: (jobs: Record<string, MutableJob>) => void): CiParityResult {
  const document = loadWorkflow()
  change(jobsOf(document))
  return verify(document)
}

function releaseMutation(
  name: string,
  change: (jobs: Record<string, MutableJob>) => void,
): CiParityResult {
  const workflow = loadReleaseWorkflows().find(candidate => candidate.name === name)
  if (!workflow)
    throw new Error(`missing release workflow ${name}`)
  const document = parseDocument(workflow.yaml)
  change(jobsOf(document))
  return verifyReleaseParity([{ name, yaml: Bun.YAML.stringify(document) }], { groups: CI_GROUPS })
}

function expectFailure(result: CiParityResult, fragment: string): void {
  expect(result.ok).toBe(false)
  expect(result.errors.some(error => error.includes(fragment))).toBe(true)
}

describe('CI parity against the real workflow', () => {
  test('accepts the checked-in workflow', () => {
    const result = verify(loadWorkflow())
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect([...result.groups].sort()).toEqual([...CI_GROUPS].sort())
  })

  test('rejects a restated check command', () => {
    const result = mutation((jobs) => {
      stepsOf(jobs, 'lint').push({ name: 'Restated lint', run: 'bun run lint:all' })
    })
    expectFailure(result, 'restates a check command')
  })

  test('rejects a bare check alias without bun run', () => {
    const result = mutation((jobs) => {
      aliasStep(jobs, 'lint').run = 'check --group lint'
    })
    expectFailure(result, 'restates a check command')
  })

  test('rejects a job without its group alias', () => {
    const result = mutation((jobs) => {
      aliasStep(jobs, 'typecheck').run = 'bun install --frozen-lockfile'
    })
    expectFailure(result, 'CI group typecheck is not wired')
  })

  test('rejects a job wired to the wrong group', () => {
    const result = mutation((jobs) => {
      aliasStep(jobs, 'lint').run = 'bun run check --group build'
    })
    expectFailure(result, 'invokes --group build')
  })

  test('rejects a disabled job', () => {
    const result = mutation((jobs) => {
      job(jobs, 'lint').if = false
    })
    expectFailure(result, 'disabled by if')
  })

  test('rejects a disabled job expression', () => {
    const result = mutation((jobs) => {
      job(jobs, 'lint').if = DISABLED_EXPRESSION
    })
    expectFailure(result, 'disabled by if')
  })

  test('rejects a disabled step', () => {
    const result = mutation((jobs) => {
      stepsOf(jobs, 'lint')[0].if = false
    })
    expectFailure(result, 'disabled by if')
  })

  test('rejects a disabled step expression', () => {
    const result = mutation((jobs) => {
      stepsOf(jobs, 'lint')[0].if = DISABLED_EXPRESSION
    })
    expectFailure(result, 'disabled by if')
  })

  test('rejects job-level continue-on-error', () => {
    const result = mutation((jobs) => {
      job(jobs, 'lint')['continue-on-error'] = true
    })
    expectFailure(result, 'must not set continue-on-error')
  })

  test('rejects step-level continue-on-error', () => {
    const result = mutation((jobs) => {
      stepsOf(jobs, 'lint')[0]['continue-on-error'] = true
    })
    expectFailure(result, 'must not set continue-on-error')
  })

  test('rejects an alias in the exempt Docker job', () => {
    const result = mutation((jobs) => {
      stepsOf(jobs, 'docker').push({ name: 'Docker alias', run: 'bun run check --group docker' })
    })
    expectFailure(result, 'exempt and must not invoke')
  })

  test('rejects an unexpected non-exempt job', () => {
    const result = mutation((jobs) => {
      jobs.extra = {
        'runs-on': 'ubuntu-latest',
        'steps': [{ run: 'bun install --frozen-lockfile' }],
      }
    })
    expectFailure(result, 'unexpected non-exempt CI job: extra')
  })
})

describe('release workflow parity', () => {
  test('accepts the checked-in release workflows', () => {
    const result = verifyReleaseParity(loadReleaseWorkflows(), { groups: CI_GROUPS })
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
  })

  test('rejects a restated check command', () => {
    const result = releaseMutation('release.yml', (jobs) => {
      stepsOf(jobs, 'gate').push({ name: 'Restated lint', run: 'bun run lint:all' })
    })
    expectFailure(result, 'restates a check command')
  })

  test('rejects a release workflow without the alias', () => {
    const result = releaseMutation('release-docker.yml', (jobs) => {
      const gate = stepsOf(jobs, 'build').find(step => step.run === 'bun run check')
      if (!gate)
        throw new Error('release-docker gate step is missing')
      gate.run = 'echo skipped'
    })
    expectFailure(result, 'must invoke the harness alias')
  })

  test('rejects an unknown release group', () => {
    const result = releaseMutation('release-npm.yml', (jobs) => {
      const gate = stepsOf(jobs, 'publish').find(step => step.run === 'bun run check --group build')
      if (!gate)
        throw new Error('release-npm build gate step is missing')
      gate.run = 'bun run check --group unknown'
    })
    expectFailure(result, 'unknown group: unknown')
  })

  test('rejects a disabled release step', () => {
    const result = releaseMutation('release.yml', (jobs) => {
      stepsOf(jobs, 'gate')[0].if = false
    })
    expectFailure(result, 'disabled by if')
  })
})
