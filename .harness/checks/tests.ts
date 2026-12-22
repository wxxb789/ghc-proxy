import type { CheckSpec } from '../lib/types'
import process from 'node:process'
import { runCommand } from '../lib/process'
import { commandResult } from '../lib/runner'

function commandCheck(
  id: string,
  title: string,
  groups: readonly string[],
  args: readonly string[],
  passed: string,
  timeoutMs = 300_000,
): CheckSpec {
  return {
    id,
    title,
    groups,
    async run(ctx) {
      return commandResult(await runCommand([process.execPath, ...args], { cwd: ctx.root, timeoutMs }), passed, { tail: true })
    },
  }
}

function windowsOnlyCommandCheck(
  id: string,
  title: string,
  groups: readonly string[],
  args: readonly string[],
  passed: string,
  timeoutMs = 300_000,
): CheckSpec {
  return {
    id,
    title,
    groups,
    optional: true,
    async run(ctx) {
      if (process.platform !== 'win32')
        return { status: 'SKIP', detail: 'Windows AOT executable builds and runs only on Windows hosts' }
      return commandResult(await runCommand([process.execPath, ...args], { cwd: ctx.root, timeoutMs }), passed, { tail: true })
    },
  }
}

export const unitTestsCheck = commandCheck('unit-tests', 'Run the isolated Bun suite and coverage gate', ['test'], ['run', 'test:coverage'], 'Bun suite and coverage gate passed', 900_000)
export const uiTestsCheck = commandCheck('ui-tests', 'Run Dashboard UI tests', ['test'], ['run', 'test:ui'], 'Vitest and jsdom passed')
export const harnessTestsCheck = commandCheck('harness-tests', 'Run harness self-tests', ['test'], ['test', './.harness/tests/'], 'Harness self-tests passed')
export const typecheckCheck = commandCheck('typecheck', 'Type-check TypeScript and Svelte sources', ['typecheck'], ['run', 'typecheck'], 'bun check and svelte-check passed')
export const eslintCheck = commandCheck('eslint', 'Run ESLint over tracked sources', ['lint'], ['run', 'lint:all'], 'ESLint passed')
export const buildCheck = commandCheck('build', 'Build the Dashboard UI and CLI bundle', ['build', 'node-current', 'windows-bun-floor'], ['run', 'build'], 'Dashboard UI and tsdown build passed', 900_000)
export const buildAotCheck = windowsOnlyCommandCheck('build-aot', 'Compile the standalone Windows AOT executable', ['windows-bun-floor'], ['run', 'build:aot'], 'Windows AOT executable compiled', 900_000)
export const aotSmokeCheck = windowsOnlyCommandCheck('aot-smoke', 'Selfcheck the standalone Windows AOT executable without Bun or Node on PATH', ['windows-bun-floor'], ['run', 'smoke:aot'], 'Windows AOT standalone executable selfcheck passed', 900_000)
export const wamTestsCheck = commandCheck('wam-tests', 'Run Windows broker authentication tests', ['windows-bun-floor'], ['test', 'tests/msc-auth-token.test.ts'], 'Windows broker authentication tests passed')
export const packagedSmokeCheck = commandCheck('packaged-smoke', 'Selfcheck the packaged CLI under Bun and Node', ['build', 'node-current', 'windows-bun-floor'], ['run', 'smoke:packaged'], 'Packaged CLI selfcheck passed under Bun and Node', 900_000)
