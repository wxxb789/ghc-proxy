import type { UpstreamRecoveryRecord } from '~/clients/upstream-queue'
import type { RouteTarget } from '~/targets'
import type { SystemOneResponse } from '~/types'

import { withTranslationErrors } from '~/lib/error'
import { getOrCreateRequestCorrelation } from '~/lib/request-logger'
import { runDirectUpstream } from '~/pipeline/direct'
import { callDecisionsUpstream, normalizeSystemOneUpstreamError } from '~/slices/decisions/translators/errors'
import { SYSTEMONE_ENDPOINT } from '~/state'
import { requireOp } from '~/targets'

import { validateSystemOneResponse } from './response'
import { parseSystemOneRequest } from './schema'

interface SystemOneCoreParams {
  body: unknown
  request: Request
  recovery?: UpstreamRecoveryRecord
  target?: RouteTarget
}

export async function handleSystemOneCore(
  { body, request, recovery, target }: SystemOneCoreParams,
): Promise<SystemOneResponse> {
  const { requestId } = getOrCreateRequestCorrelation(request)
  const { signal } = request
  const payload = parseSystemOneRequest(body)
  return runDirectUpstream(
    {
      request,
      requestId,
      signal,
      recovery,
      target,
      model: {
        id: payload.model,
        requiredEndpoint: SYSTEMONE_ENDPOINT,
        unsupportedMessage: 'The selected model does not support the systemone endpoint.',
      },
    },
    async ({ target: activeTarget, callContext, resolvedModel }) => {
      const raw = await callDecisionsUpstream(
        () => requireOp(activeTarget, 'systemOne')({ ...payload, model: resolvedModel!.id }, {
          ...callContext,
          errorMapper: normalizeSystemOneUpstreamError,
        }),
        signal,
        'Upstream System One response was not valid JSON.',
        'invalid_upstream_systemone_response',
      )
      return withTranslationErrors(() => validateSystemOneResponse(raw, payload.questions))
    },
  )
}
