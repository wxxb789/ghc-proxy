import type { CheckResult, CheckSpec } from '../lib/types'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { verifyCiParity, verifyReleaseParity } from '../lib/ci-parity'
import { errorMessage, normalizeOutput, resolveExecutable, runCommand } from '../lib/process'
import { commandResult, failureLines } from '../lib/runner'
import { CI_GROUPS, EXEMPT_CI_JOBS, isRecord } from '../lib/types'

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
const LOCKFILE_FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string, pattern: RegExp }> = [
  { label: 'corporate mirror URL (visualstudio.com)', pattern: /visualstudio\.com/i },
  { label: 'corporate mirror URL (packagefeedproxy)', pattern: /packagefeedproxy/i },
  { label: 'corporate mirror URL (dev.azure.com)', pattern: /dev\.azure\.com/i },
  { label: 'internal tarball override', pattern: /\btarball:\s*["']?(?!https?:\/\/registry\.npmjs\.org\/)\S+/i },
  { label: 'non-neutral registry URL', pattern: /https?:\/\//i },
  { label: 'SHA-1 integrity hash', pattern: /\bsha1-[A-Za-z0-9+/=]+/ },
]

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
  const packageJson: unknown = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  return isRecord(packageJson) && isRecord(packageJson.engines) ? packageJson.engines.node : undefined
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

export function inspectLockfile(content: string, filename = 'bun.lock'): string[] {
  const violations: string[] = []
  const lines = normalizeOutput(content).split('\n')
  for (const [index, line] of lines.entries()) {
    for (const rule of LOCKFILE_FORBIDDEN_PATTERNS) {
      if (rule.pattern.test(line)) {
        violations.push(`${filename}:${index + 1}: ${rule.label}`)
        break
      }
    }
  }
  return violations
}

export function gitleaksUnavailable(detail: string, ci: boolean): CheckResult {
  return ci
    ? { status: 'FAIL', detail: `${detail} (CI requires gitleaks secret scanning)` }
    : { status: 'SKIP', detail }
}

export function parseNullDelimitedPaths(output: string): string[] {
  return output.split('\0').filter(entry => entry.length > 0)
}

export function stageWorkingTreeFiles(root: string, files: readonly string[], destination: string): number {
  let staged = 0
  for (const relativePath of files) {
    const sourcePath = path.resolve(root, relativePath)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(sourcePath)
    }
    catch {
      continue
    }
    if (!stat.isFile())
      continue
    const targetPath = path.join(destination, relativePath)
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    try {
      fs.linkSync(sourcePath, targetPath)
    }
    catch {
      fs.copyFileSync(sourcePath, targetPath)
    }
    staged += 1
  }
  return staged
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

export const lockfileCheck: CheckSpec = {
  id: 'lockfile',
  title: 'Verify bun.lock has no corporate mirrors or SHA-1 hashes',
  groups: ['lint'],
  run(ctx) {
    const lockfilePath = path.join(ctx.root, 'bun.lock')
    let content: string
    try {
      content = fs.readFileSync(lockfilePath, 'utf8')
    }
    catch (error) {
      return { status: 'FAIL', detail: `cannot read bun.lock: ${errorMessage(error)}` }
    }

    if (content.trim().length === 0)
      return { status: 'FAIL', detail: 'bun.lock is empty' }

    const violations = inspectLockfile(content)
    if (violations.length === 0)
      return { status: 'PASS', detail: 'bun.lock is registry-neutral with no SHA-1 entries' }

    return {
      status: 'FAIL',
      detail: `${violations.length} lockfile hygiene violation(s)`,
      lines: violations,
    }
  },
}

export const secretsCheck: CheckSpec = {
  id: 'secrets',
  title: 'Scan working-tree files for leaked secrets with gitleaks',
  groups: ['lint'],
  optional: true,
  async run(ctx) {
    const ci = process.env.CI === 'true'
    const gitleaks = resolveExecutable('gitleaks')
    if (!gitleaks)
      return gitleaksUnavailable('gitleaks is not on PATH', ci)

    const configPath = path.join(ctx.root, '.gitleaks.toml')
    if (!fs.existsSync(configPath))
      return { status: 'FAIL', detail: '.gitleaks.toml is missing' }

    const git = resolveExecutable('git')
    if (!git)
      return gitleaksUnavailable('git is not on PATH', ci)

    const listed = await runCommand(
      [git, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: ctx.root, timeoutMs: 60_000 },
    )
    if (listed.setupError)
      return gitleaksUnavailable(listed.setupError, ci)
    if (listed.timedOut)
      return { status: 'FAIL', detail: 'git ls-files timed out', lines: failureLines(listed) }
    if (listed.exitCode !== 0)
      return { status: 'FAIL', detail: `git ls-files exited ${listed.exitCode ?? 'unknown'}`, lines: failureLines(listed) }

    const files = parseNullDelimitedPaths(listed.stdout)
    if (files.length === 0)
      return { status: 'FAIL', detail: 'git ls-files returned no working-tree files' }

    const stagingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ghc-harness-secrets-'))
    try {
      const staged = stageWorkingTreeFiles(ctx.root, files, stagingDirectory)
      if (staged === 0)
        return { status: 'FAIL', detail: 'no readable working-tree files to scan' }

      const result = await runCommand(
        [gitleaks, 'dir', '--no-banner', '--redact', '--config', configPath, stagingDirectory],
        { cwd: ctx.root, timeoutMs: 120_000 },
      )
      if (result.setupError)
        return gitleaksUnavailable(result.setupError, ci)
      return commandResult(result, `gitleaks scanned ${staged} working-tree files, no secrets found`)
    }
    finally {
      fs.rmSync(stagingDirectory, { recursive: true, force: true })
    }
  },
}

export const ciParityCheck: CheckSpec = {
  id: 'ci-parity',
  title: 'Verify CI jobs delegate to harness groups',
  groups: ['lint'],
  async run(ctx) {
    const workflowsDirectory = path.join(ctx.root, '.github', 'workflows')
    let workflow: string
    let releaseWorkflows: Array<{ name: string, yaml: string }>
    try {
      workflow = fs.readFileSync(path.join(workflowsDirectory, 'ci.yml'), 'utf8')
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
