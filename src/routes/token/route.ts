import { Elysia } from 'elysia'

import { rejectNonLoopbackPeer } from '~/routes/middleware/loopback-guard'

import { handleTokenCore } from './handler'

export function createTokenRoute() {
  return new Elysia()
    .onBeforeHandle(({ request, server }) => rejectNonLoopbackPeer(request, server))
    .get('/token', () => handleTokenCore())
}
