import type { CheckSpec } from '../lib/types'

import process from 'node:process'
import { runCommand } from '../lib/process'
import { commandResult } from '../lib/result'

export const unitTestsCheck: CheckSpec = {
  id: 'unit-tests',
  title: 'Run the split Bun suite and coverage gate',
  groups: ['test'],
  timeoutMs: 900_000,
  async run(ctx) {
    const result = await runCommand([process.execPath, 'run', 'test:coverage'], {
      cwd: ctx.root,
      timeoutMs: 900_000,
    })
    return commandResult(result, 'Bun suite and coverage gate passed', { tail: true })
  },
}

export const uiTestsCheck: CheckSpec = {
  id: 'ui-tests',
  title: 'Run Dashboard UI tests',
  groups: ['test'],
  timeoutMs: 300_000,
  async run(ctx) {
    const result = await runCommand([process.execPath, 'run', 'test:ui'], {
      cwd: ctx.root,
      timeoutMs: 300_000,
    })
    return commandResult(result, 'Vitest and jsdom passed', { tail: true })
  },
}

export const harnessTestsCheck: CheckSpec = {
  id: 'harness-tests',
  title: 'Run harness self-tests',
  groups: ['test'],
  timeoutMs: 300_000,
  async run(ctx) {
    const result = await runCommand([process.execPath, 'test', './.harness/tests/'], {
      cwd: ctx.root,
      timeoutMs: 300_000,
    })
    return commandResult(result, 'Harness self-tests passed', { tail: true })
  },
}
