import { Elysia } from 'elysia'

import { getOrCreateRequestCorrelation } from '~/lib/request-logger'
import { createRequestRecoveryRecord } from '~/pipeline/direct'
import { requestGuardPlugin } from '~/pipeline/request-guard'
import { runtimeStore } from '~/state'

import { handleModelsCore } from './handler'

export function createModelRoutes() {
  return new Elysia()
    .use(requestGuardPlugin)
    .get('/models', async ({ request }) => {
      const { requestId } = getOrCreateRequestCorrelation(request)
      return handleModelsCore(
        undefined,
        createRequestRecoveryRecord(request),
        request.signal,
        () => runtimeStore.requests.markAborted(requestId),
      )
    }, { guarded: true })
}
