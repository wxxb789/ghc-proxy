import { Elysia } from 'elysia'

import { createRequestRecoveryRecord } from '~/clients/factory'
import { disableIdleTimeout } from '~/lib/request-timeout'
import { requestGuardPlugin } from '~/routes/middleware/request-guard'

import { handleSystemOneCore } from './handler'

export function createSystemOneRoutes() {
  return new Elysia()
    .use(requestGuardPlugin)
    .post('/systemone', ({ body, request, server }) => {
      disableIdleTimeout(server, request)
      return handleSystemOneCore({
        body,
        request,
        recovery: createRequestRecoveryRecord(request),
      })
    }, { guarded: true })
}
