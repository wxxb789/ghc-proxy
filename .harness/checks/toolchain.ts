import type { CheckSpec } from '../lib/types'

import process from 'node:process'
import { runCommand } from '../lib/process'
import { commandResult } from '../lib/result'

export const typecheckCheck: CheckSpec = {
  id: 'typecheck',
  title: 'Type-check TypeScript and Svelte sources',
  groups: ['typecheck'],
  timeoutMs: 300_000,
  async run(ctx) {
    const result = await runCommand([process.execPath, 'run', 'typecheck'], {
      cwd: ctx.root,
      timeoutMs: 300_000,
    })
    return commandResult(result, 'tsc and svelte-check passed')
  },
}
