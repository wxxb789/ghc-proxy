import type { ExecutionResult } from '~/lib/execution-strategy'
import type { RouteTarget } from '~/targets'
import type { UpstreamRecoveryRecord } from '~/targets/upstream-queue'
import type { ImageResponse, ImageStreamChunk } from '~/types'

import { passthroughSSEChunk, runStrategy } from '~/lib/execution-strategy'
import { isTimeoutLikeError } from '~/lib/timeout-error'
import { runDirectStreamableUpstream } from '~/pipeline/direct'
import {
  parseImageEditFormData,
  parseImageEditRequest,
  parseImageGenerationRequest,
} from '~/slices/images/schema'
import { runtimeStore } from '~/state'
import { requireOp } from '~/targets'
import { isAsyncIterable } from '~/util/async-iterable'

export interface ImageCoreParams {
  operation: 'generations' | 'edits'
  body: unknown
  request: Request
  requestId: string
  target?: RouteTarget
  recovery?: UpstreamRecoveryRecord
}

export async function handleImagesCore({
  operation,
  body,
  request,
  requestId,
  target,
  recovery,
}: ImageCoreParams): Promise<ExecutionResult> {
  const parsed = operation === 'generations'
    ? { kind: 'generations' as const, payload: parseImageGenerationRequest(body) }
    : {
        kind: 'edits' as const,
        payload: body instanceof FormData ? parseImageEditFormData(body) : parseImageEditRequest(body),
      }
  const payload = parsed.payload
  const model = payload instanceof FormData ? payload.get('model') : payload.model
  const endpoint = operation === 'generations' ? '/v1/images/generations' : '/v1/images/edits'

  // An omitted edit model belongs to the upstream; do not select a local default.
  return runDirectStreamableUpstream(
    {
      request,
      requestId,
      target,
      recovery,
      ...(typeof model === 'string' ? { model: { id: model, requiredEndpoint: endpoint } } : {}),
    },
    ({ target: activeTarget, upstreamSignal, callContext, effectiveModel }) => {
      if (typeof model === 'string' && effectiveModel && model !== effectiveModel) {
        if (payload instanceof FormData)
          payload.set('model', effectiveModel)
        else
          payload.model = effectiveModel
      }

      const imagesOp = requireOp(activeTarget, 'images')
      return runStrategy<ImageResponse | AsyncIterable<ImageStreamChunk>, ImageStreamChunk>({
        execute: () => parsed.kind === 'generations'
          ? imagesOp.generate(parsed.payload, callContext)
          : imagesOp.edit(parsed.payload, callContext),
        isStream: isAsyncIterable<ImageStreamChunk>,
        translateResult: result => result,
        translateStreamChunk: chunk => passthroughSSEChunk(chunk, chunk.data ?? ''),
        onStreamError(error) {
          const timeout = isTimeoutLikeError(error)
          return {
            event: 'error',
            data: JSON.stringify({
              error: {
                type: timeout ? 'timeout_error' : 'server_error',
                message: timeout ? 'Upstream image request timed out.' : 'Upstream image stream failed.',
              },
            }),
          }
        },
      }, upstreamSignal, {
        onStreamError: error => runtimeStore.recordStreamError(requestId, error),
      })
    },
  )
}
