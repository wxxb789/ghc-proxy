import { Elysia } from 'elysia'

import { rejectNonLoopbackPeer } from '~/pipeline/loopback-guard'

import { handleTokenCore } from './token-handler'

export function createTokenRoute() {
  return new Elysia()
    .onBeforeHandle(({ request, server }) => rejectNonLoopbackPeer(request, server))
    .get('/token', () => handleTokenCore())
}
