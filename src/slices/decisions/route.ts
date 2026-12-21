import { Elysia } from 'elysia'

import { getOrCreateRequestCorrelation } from '~/lib/request-logger'
import { disableIdleTimeout } from '~/lib/request-timeout'
import { createRequestRecoveryRecord } from '~/pipeline/direct'
import { requestGuardPlugin } from '~/pipeline/request-guard'

import { handleDecisionsCore } from './handler'

export function createDecisionRoutes() {
  return new Elysia()
    .use(requestGuardPlugin)
    .post('/decisions', async ({ body, request, server }) => {
      disableIdleTimeout(server, request)
      const { requestId } = getOrCreateRequestCorrelation(request)
      return handleDecisionsCore({
        body,
        signal: request.signal,
        headers: request.headers,
        request,
        requestId,
        recovery: createRequestRecoveryRecord(request),
      })
    }, { guarded: true })
}
