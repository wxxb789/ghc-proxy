import type { CheckResult, CheckSpec, ExecutedCheck } from './lib/types'

import process from 'node:process'
import { packageContentsCheck } from './checks/build'
import { ciParityCheck, enginesNodeCheck, eolCheck, locCheck, lockfileCheck, secretsCheck } from './checks/lint'
import { aotSmokeCheck, buildAotCheck, buildCheck, eslintCheck, harnessTestsCheck, packagedSmokeCheck, typecheckCheck, uiTestsCheck, unitTestsCheck, wamTestsCheck } from './checks/tests'
import { errorMessage } from './lib/process'
import { finalize, isDirectRun, renderHuman, renderJson, renderList, resolveRepoRootFrom, selectChecks, validateRegistry } from './lib/runner'
import { CI_GROUPS, isCiGroup } from './lib/types'

const REPO_ROOT = resolveRepoRootFrom(import.meta.url, 1)

export const CHECKS: readonly CheckSpec[] = [
  eslintCheck,
  enginesNodeCheck,
  eolCheck,
  lockfileCheck,
  locCheck,
  secretsCheck,
  ciParityCheck,
  typecheckCheck,
  unitTestsCheck,
  uiTestsCheck,
  harnessTestsCheck,
  wamTestsCheck,
  buildCheck,
  buildAotCheck,
  packageContentsCheck,
  packagedSmokeCheck,
  aotSmokeCheck,
]

const USAGE = `Usage: bun .harness/check.ts [options]

Options:
  --group <name>  Run one CI job group
  --list          List check ids and groups
  --json          Emit one JSON result object (no human output)
  --help          Show this help (must be used alone)

Groups: ${CI_GROUPS.join(', ')}

Exit codes: 0 pass, 1 check failure, 2 bad invocation.`

interface ParsedArgs {
  group?: string
  json: boolean
  list: boolean
  help: boolean
}

type ParseOutcome
  = | { ok: true, args: ParsedArgs }
    | { ok: false, error: string }

export function parseArgs(argv: readonly string[]): ParseOutcome {
  if (argv.includes('--help') || argv.includes('-h')) {
    if (argv.length !== 1)
      return { ok: false, error: '--help must be used alone' }
    return { ok: true, args: { json: false, list: false, help: true } }
  }

  if (argv.includes('--list')) {
    if (argv.length !== 1)
      return { ok: false, error: '--list must be used alone' }
    return { ok: true, args: { json: false, list: true, help: false } }
  }

  let group: string | undefined
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') {
      json = true
      continue
    }
    if (argument === '--group') {
      if (group !== undefined)
        return { ok: false, error: '--group may be given only once' }
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-'))
        return { ok: false, error: '--group requires a value' }
      group = value
      index += 1
      continue
    }
    return { ok: false, error: `unknown argument: ${argument}` }
  }

  if (group !== undefined && !isCiGroup(group))
    return { ok: false, error: `unknown group: ${group}` }

  return { ok: true, args: { group, json, list: false, help: false } }
}

function stackLines(error: unknown): string[] {
  return error instanceof Error && error.stack
    ? error.stack.split('\n')
    : [errorMessage(error)]
}

async function execute(spec: CheckSpec, root: string): Promise<ExecutedCheck> {
  const started = performance.now()
  let result: CheckResult
  try {
    result = await spec.run({ root })
  }
  catch (error) {
    result = {
      status: 'FAIL',
      detail: `check threw: ${errorMessage(error)}`,
      lines: stackLines(error),
    }
  }
  return {
    spec,
    status: result.status,
    detail: result.detail,
    ms: Math.max(0, Math.round(performance.now() - started)),
    lines: result.lines ?? [],
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv)
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n\n${USAGE}\n`)
    return 2
  }

  if (parsed.args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const registryErrors = validateRegistry(CHECKS)
  if (registryErrors.length > 0) {
    process.stderr.write(`invalid check registry:\n${registryErrors.join('\n')}\n`)
    return 2
  }

  if (parsed.args.list) {
    process.stdout.write(`${renderList(CHECKS, CI_GROUPS)}\n`)
    return 0
  }

  const executed: ExecutedCheck[] = []
  for (const spec of selectChecks(CHECKS, parsed.args.group))
    executed.push(await execute(spec, REPO_ROOT))

  const verdict = finalize(executed)
  const output = parsed.args.json ? renderJson(verdict) : renderHuman(parsed.args.group, verdict)
  process.stdout.write(`${output}\n`)
  return verdict.ok ? 0 : 1
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  void main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(`check: ${errorMessage(error)}\n`)
      process.exitCode = 2
    })
}
