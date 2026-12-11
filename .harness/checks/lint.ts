import type { CheckResult, CheckSpec } from '../lib/types'
import fs from 'node:fs'
import path from 'node:path'

import process from 'node:process'
import { verifyCiParity, verifyReleaseParity } from '../lib/ci-parity'
import { CI_GROUPS, EXEMPT_CI_JOBS } from '../lib/groups'
import { isRecord } from '../lib/guards'
import { errorMessage, normalizeOutput, resolveExecutable, runCommand } from '../lib/process'
import { commandResult, failureLines } from '../lib/result'

export interface NodeProbe {
  major: number
  version: string
  lts: string | null
}

export interface EolEntry {
  indexMode: string
  path: string
}

const NON_LF_INDEX_MODES: Record<string, true> = { 'i/crlf': true, 'i/mixed': true }
const ENGINES_NODE_PATTERN = /^>=\d+$/
const WHITESPACE = /\s+/
const RELEASE_WORKFLOW_PATTERN = /^release.*\.ya?ml$/

export function parseNodeProbe(output: string): NodeProbe | undefined {
  try {
    const value: unknown = JSON.parse(output.trim())
    if (!isRecord(value) || typeof value.version !== 'string')
      return undefined
    if (typeof value.lts !== 'string' && value.lts !== null)
      return undefined
    const major = Number.parseInt(value.version.split('.')[0], 10)
    if (!Number.isInteger(major) || major <= 0)
      return undefined
    return { major, version: value.version, lts: value.lts }
  }
  catch {
    return undefined
  }
}

export function enginesNodeUnavailable(detail: string, ci: boolean): CheckResult {
  return ci
    ? { status: 'FAIL', detail: `${detail} (CI requires engines.node validation)` }
    : { status: 'SKIP', detail }
}

export function evaluateEnginesNode(enginesNode: unknown, probe: NodeProbe, ci = false): CheckResult {
  if (typeof enginesNode !== 'string' || enginesNode.length === 0)
    return { status: 'FAIL', detail: 'package.json is missing engines.node' }
  if (!ENGINES_NODE_PATTERN.test(enginesNode))
    return { status: 'FAIL', detail: `engines.node must use the >=<major> form, found ${JSON.stringify(enginesNode)}` }
  if (probe.lts === null) {
    return enginesNodeUnavailable(
      `Node ${probe.version} is not an LTS release; the baseline is checked on latest LTS`,
      ci,
    )
  }
  const expected = `>=${probe.major}`
  if (enginesNode !== expected)
    return { status: 'FAIL', detail: `engines.node must be ${expected} for the latest Node.js LTS, found ${enginesNode}` }
  return { status: 'PASS', detail: `engines.node ${enginesNode} matches Node ${probe.major} LTS` }
}

function readNodeEngine(root: string): unknown {
  const raw = fs.readFileSync(path.join(root, 'package.json'), 'utf8')
  const packageJson: unknown = JSON.parse(raw)
  if (!isRecord(packageJson) || !isRecord(packageJson.engines))
    return undefined
  return packageJson.engines.node
}

export function parseEolOutput(output: string): EolEntry[] {
  const entries: EolEntry[] = []
  for (const line of normalizeOutput(output).split('\n')) {
    if (line.trim().length === 0)
      continue
    const tab = line.indexOf('\t')
    const meta = tab === -1 ? line : line.slice(0, tab)
    const indexMode = meta.trim().split(WHITESPACE)[0]
    if (!indexMode?.startsWith('i/'))
      continue
    entries.push({ indexMode, path: tab === -1 ? '' : line.slice(tab + 1) })
  }
  return entries
}

export function eolViolations(entries: readonly EolEntry[]): EolEntry[] {
  return entries.filter(entry => Object.hasOwn(NON_LF_INDEX_MODES, entry.indexMode))
}

export const eslintCheck: CheckSpec = {
  id: 'eslint',
  title: 'Run ESLint over tracked sources',
  groups: ['lint'],
  async run(ctx) {
    const result = await runCommand([process.execPath, 'run', 'lint:all'], {
      cwd: ctx.root,
      timeoutMs: 300_000,
    })
    return commandResult(result, 'ESLint passed')
  },
}

export const enginesNodeCheck: CheckSpec = {
  id: 'engines-node',
  title: 'Verify engines.node tracks the latest Node.js LTS',
  groups: ['lint'],
  optional: true,
  async run(ctx) {
    const ci = process.env.CI === 'true'
    const node = resolveExecutable('node')
    if (!node)
      return enginesNodeUnavailable('node is not on PATH', ci)

    const result = await runCommand(
      [node, '-p', 'JSON.stringify({ version: process.versions.node, lts: process.release.lts })'],
      { cwd: ctx.root, timeoutMs: 30_000 },
    )
    if (result.setupError)
      return enginesNodeUnavailable(result.setupError, ci)
    if (result.timedOut || result.exitCode !== 0)
      return enginesNodeUnavailable('could not query the node version probe', ci)

    const probe = parseNodeProbe(result.stdout)
    if (!probe)
      return enginesNodeUnavailable('could not parse the node version probe', ci)

    try {
      return evaluateEnginesNode(readNodeEngine(ctx.root), probe, ci)
    }
    catch (error) {
      return { status: 'FAIL', detail: `cannot read package.json engines.node: ${errorMessage(error)}` }
    }
  },
}

export const eolCheck: CheckSpec = {
  id: 'eol',
  title: 'Verify tracked text files use LF',
  groups: ['lint'],
  async run(ctx) {
    const git = resolveExecutable('git')
    if (!git)
      return { status: 'SKIP', detail: 'git is not on PATH' }

    const result = await runCommand([git, 'ls-files', '--eol'], {
      cwd: ctx.root,
      timeoutMs: 60_000,
    })
    if (result.setupError)
      return { status: 'SKIP', detail: result.setupError }
    if (result.timedOut)
      return { status: 'FAIL', detail: 'git ls-files --eol timed out', lines: failureLines(result) }
    if (result.exitCode !== 0)
      return { status: 'FAIL', detail: `git ls-files --eol exited ${result.exitCode ?? 'unknown'}`, lines: failureLines(result) }

    const entries = parseEolOutput(result.stdout)
    if (entries.length === 0)
      return { status: 'FAIL', detail: 'git ls-files --eol returned no tracked files' }

    const violations = eolViolations(entries)
    if (violations.length === 0)
      return { status: 'PASS', detail: `${entries.length} tracked files use LF` }

    return {
      status: 'FAIL',
      detail: `${violations.length} tracked file(s) use CRLF or mixed line endings`,
      lines: violations.map(entry => `${entry.path || '(unknown path)'}: ${entry.indexMode}`),
    }
  },
}

export const ciParityCheck: CheckSpec = {
  id: 'ci-parity',
  title: 'Verify CI jobs delegate to harness groups',
  groups: ['lint'],
  async run(ctx) {
    const workflowPath = path.join(ctx.root, '.github', 'workflows', 'ci.yml')
    let workflow: string
    let releaseWorkflows: Array<{ name: string, yaml: string }>
    try {
      workflow = fs.readFileSync(workflowPath, 'utf8')
      const workflowsDirectory = path.join(ctx.root, '.github', 'workflows')
      releaseWorkflows = fs.readdirSync(workflowsDirectory)
        .filter(name => RELEASE_WORKFLOW_PATTERN.test(name))
        .sort()
        .map(name => ({
          name,
          yaml: fs.readFileSync(path.join(workflowsDirectory, name), 'utf8'),
        }))
    }
    catch (error) {
      return { status: 'FAIL', detail: `cannot read workflow files: ${errorMessage(error)}` }
    }

    const ciResult = verifyCiParity(workflow, {
      groups: CI_GROUPS,
      exemptJobs: EXEMPT_CI_JOBS,
    })
    const releaseResult = verifyReleaseParity(releaseWorkflows, { groups: CI_GROUPS })
    const errors = [...ciResult.errors, ...releaseResult.errors]
    if (errors.length === 0) {
      return {
        status: 'PASS',
        detail: `${ciResult.groups.length} CI groups wired across ${ciResult.jobs.length} jobs; ${releaseWorkflows.length} release workflows gated`,
      }
    }

    return {
      status: 'FAIL',
      detail: `${errors.length} CI parity error(s)`,
      lines: errors,
    }
  },
}
