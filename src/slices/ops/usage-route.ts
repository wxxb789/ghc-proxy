import { Elysia } from 'elysia'

import { rejectNonLoopbackPeer } from '~/pipeline/loopback-guard'

import { handleUsageCore } from './usage-handler'

export function createUsageRoute() {
  return new Elysia()
    .onBeforeHandle(({ request, server }) => rejectNonLoopbackPeer(request, server))
    .get('/usage', async () => handleUsageCore())
}
