import type { UpstreamRecoveryRecord } from '~/clients/upstream-queue'
import type { RouteTarget } from '~/targets'
import type { DecisionsResponse } from '~/types'

import { supportsEndpoint } from '~/core/capabilities'
import { throwInvalidRequestError, withTranslationErrors } from '~/lib/error'
import { runDirectUpstream } from '~/pipeline/direct'
import { DECISIONS_ENDPOINT, SYSTEMONE_ENDPOINT } from '~/state'
import { requireOp } from '~/targets'
import { parseDecisionsRequest } from './schema'
import { callDecisionsUpstream, normalizeDecisionsUpstreamError } from './translators/errors'
import { buildNativeDecisionsRequest, restoreNativeDecisionsResponse } from './translators/native'
import { translateDecisionsRequest } from './translators/openai-to-systemone'
import { translateDecisionsResponse } from './translators/systemone-to-openai'

export interface DecisionsCoreParams {
  body: unknown
  signal: AbortSignal
  headers: Headers
  request: Request
  requestId: string
  recovery?: UpstreamRecoveryRecord
  target?: RouteTarget
}

export async function handleDecisionsCore(
  { body, signal, headers, request, requestId, recovery, target }: DecisionsCoreParams,
): Promise<DecisionsResponse> {
  void headers
  const payload = parseDecisionsRequest(body)
  return runDirectUpstream(
    {
      request,
      requestId,
      signal,
      recovery,
      target,
      model: { id: payload.model },
    },
    async ({ target: activeTarget, callContext, resolvedModel }) => {
      const callUpstream = (call: () => Promise<unknown>) => callDecisionsUpstream(
        call,
        signal,
        'Upstream decisions response was not valid JSON.',
        'invalid_upstream_decisions_response',
      )

      // Models served on Copilot's native Decisions endpoint take the public
      // body as-is; System One models need the translated request.
      if (supportsEndpoint(resolvedModel, DECISIONS_ENDPOINT)) {
        const native = buildNativeDecisionsRequest(payload, resolvedModel!.id)
        const raw = await callUpstream(() => requireOp(activeTarget, 'decisions')(native.upstream, callContext))
        return withTranslationErrors(() => restoreNativeDecisionsResponse(raw, native))
      }
      if (!supportsEndpoint(resolvedModel, SYSTEMONE_ENDPOINT)) {
        throwInvalidRequestError(
          'The selected model does not support the decisions endpoint.',
          'model',
        )
      }

      const translation = withTranslationErrors(() => translateDecisionsRequest({
        ...payload,
        model: resolvedModel!.id,
      }))
      const raw = await callUpstream(() => requireOp(activeTarget, 'systemOne')(translation.upstream, {
        ...callContext,
        errorMapper: (message, response) =>
          normalizeDecisionsUpstreamError(message, response, translation.questions),
      }))

      return withTranslationErrors(() => translateDecisionsResponse(raw, translation))
    },
  )
}
