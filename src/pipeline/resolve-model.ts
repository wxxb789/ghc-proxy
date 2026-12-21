import type { ModelMappingInfo, ModelTransformTag } from '~/lib/request-logger'
import type { Model } from '~/types'

import { modelCache } from '~/state'
import { applyModelRewrite } from './model-rewrite'

export interface ModelPayload {
  model: string
}

export type ModelPolicyStep = ModelMappingInfo['steps'][number]

interface ResolveRequestModelInput<TPayload extends ModelPayload> {
  /** Mutated in place: `model` is updated to the resolved id. */
  payload: TPayload
  modelPolicy?: (payload: TPayload) => ModelPolicyStep | undefined
}

export interface ResolveRequestModelResult {
  /** Final model id after all transforms. */
  model: string
  /** Cached model record for `model`, if Copilot advertises it. */
  resolvedModel: Model | undefined
  /** Request-log trace: the original id plus one entry per transform. */
  modelMapping: ModelMappingInfo
}

/**
 * Resolve the model a request should be dispatched with.
 *
 * Applies, in order:
 * 1. model rewrite -- user `modelRewrites` rules, then dash/dot normalization
 * 2. the slice's model policy, if supplied
 * 3. lookup against the cached Copilot model list
 *
 * Order is load-bearing: policy inspects `payload.model`, so the rewrite must
 * be written back to the payload before policy runs. Both steps mutate
 * `payload.model` directly, which is also what dispatch reads downstream.
 */
export function resolveRequestModel<TPayload extends ModelPayload>(
  { payload, modelPolicy }: ResolveRequestModelInput<TPayload>,
): ResolveRequestModelResult {
  const originalModel = payload.model
  const steps: ModelMappingInfo['steps'] = []

  const rewrite = applyModelRewrite(payload)
  if (rewrite.reason) {
    steps.push({
      tag: rewrite.reason satisfies ModelTransformTag,
      from: originalModel,
      to: rewrite.model,
    })
  }

  const policyStep = modelPolicy?.(payload)
  if (policyStep) {
    steps.push(policyStep)
    payload.model = policyStep.to
  }

  return {
    model: payload.model,
    resolvedModel: modelCache.findById(payload.model),
    modelMapping: { originalModel, steps },
  }
}
