import { Elysia } from 'elysia'

import { rejectNonLoopbackPeer } from '~/routes/middleware/loopback-guard'

import { handleUsageCore } from './handler'

export function createUsageRoute() {
  return new Elysia()
    .onBeforeHandle(({ request, server }) => rejectNonLoopbackPeer(request, server))
    .get('/usage', async () => handleUsageCore())
}
