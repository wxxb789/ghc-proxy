import type { RouteTarget, TargetCallContext } from '~/targets'
import type { UpstreamRecoveryRecord } from '~/targets/upstream-queue'
import type { Model } from '~/types'

import { cacheModels } from '~/clients/factory'
import { supportsEndpoint } from '~/core/capabilities'
import { throwInvalidRequestError } from '~/lib/error'
import { getOrCreateRequestCorrelation } from '~/lib/request-logger'
import { ClientAbortError, createUpstreamSignalFromConfig, withUpstreamSignal } from '~/lib/upstream-signal'
import { resolveRequestModel } from '~/pipeline/resolve-model'
import { getCurrentRouteTarget, getRequestAccountName, modelCache, runtimeStore } from '~/state'

export interface DirectModelRequirement {
  readonly id: string
  readonly requiredEndpoint?: string
  readonly unsupportedMessage?: string
}

export interface DirectUpstreamContext {
  readonly target: RouteTarget
  readonly callContext: TargetCallContext
  readonly resolvedModel: Model | undefined
}

export interface DirectStreamableContext {
  readonly target: RouteTarget
  readonly upstreamSignal: ReturnType<typeof createUpstreamSignalFromConfig>
  readonly callContext: TargetCallContext
  readonly effectiveModel: string | undefined
}

export interface RunDirectUpstreamOptions {
  /** HTTP request used to derive recovery correlation when `recovery` is omitted. */
  readonly request?: Request
  readonly requestId?: string
  readonly signal?: AbortSignal
  readonly onClientAbort?: () => void
  readonly target?: RouteTarget
  readonly recovery?: UpstreamRecoveryRecord
  /**
   * When set, ensures the model catalog is warm, resolves `id` (rewrites +
   * normalization + catalog lookup), records the mapping for Dashboard
   * observability, and validates that the model exists (and optionally supports
   * `requiredEndpoint`).
   */
  readonly model?: DirectModelRequirement
}

export function createRequestRecoveryRecord(request: Request): UpstreamRecoveryRecord {
  const { requestId, callerRequestId } = getOrCreateRequestCorrelation(request)
  return {
    requestId,
    accountName: getRequestAccountName(request),
    ...(callerRequestId ? { callerRequestId } : {}),
    callerSignal: request.signal,
    retryCount: 0,
  }
}

async function resolveDirectUpstreamModel(
  target: RouteTarget,
  requirement: DirectModelRequirement,
  options: {
    requestId?: string
    signal?: AbortSignal
    recovery?: UpstreamRecoveryRecord
  } = {},
): Promise<{ resolvedModel: Model, effectiveModel: string }> {
  if (options.requestId)
    runtimeStore.requests.recordRequestedModel(options.requestId, requirement.id)

  if (!modelCache.getModels()?.data.length)
    await cacheModels(target, { signal: options.signal, recovery: options.recovery })

  const payload = { model: requirement.id }
  const resolved = resolveRequestModel({ payload })
  if (options.requestId)
    runtimeStore.requests.recordModelMapping(options.requestId, resolved.modelMapping)

  if (!resolved.resolvedModel)
    throwInvalidRequestError(requirement.unsupportedMessage ?? 'The selected model could not be resolved.', 'model')

  if (
    requirement.requiredEndpoint
    && !supportsEndpoint(resolved.resolvedModel, requirement.requiredEndpoint)
  ) {
    throwInvalidRequestError(
      requirement.unsupportedMessage
      ?? `The selected model does not advertise ${requirement.requiredEndpoint}.`,
      'model',
    )
  }

  return { resolvedModel: resolved.resolvedModel, effectiveModel: resolved.model }
}

/**
 * Shared upstream lifecycle for direct JSON slices (`decisions`, `systemone`,
 * `embeddings`). Owns pre-abort checks, linked upstream deadline cleanup,
 * active RouteTarget resolution, recovery correlation, lazy model-catalog
 * warm-up, model mapping observability, and optional endpoint gating.
 */
export async function runDirectUpstream<T>(
  options: RunDirectUpstreamOptions,
  execute: (ctx: DirectUpstreamContext) => Promise<T>,
): Promise<T> {
  const target = options.target ?? getCurrentRouteTarget()
  const recovery = options.recovery ?? (options.request ? createRequestRecoveryRecord(options.request) : undefined)
  const signal = options.signal ?? options.request?.signal
  const onClientAbort = options.onClientAbort
    ?? (options.requestId ? () => runtimeStore.requests.markAborted(options.requestId!) : undefined)

  const runWithSignal = async (upstreamSignal?: AbortSignal): Promise<T> => {
    const resolved = options.model
      ? await resolveDirectUpstreamModel(target, options.model, {
          requestId: options.requestId,
          signal: upstreamSignal,
          recovery,
        })
      : undefined

    const callContext: TargetCallContext = {
      ...(upstreamSignal ? { signal: upstreamSignal } : {}),
      ...(recovery ? { recovery } : {}),
    }

    return execute({
      target,
      callContext,
      resolvedModel: resolved?.resolvedModel,
    })
  }

  if (!signal)
    return runWithSignal(undefined)

  return withUpstreamSignal(signal, onClientAbort, runWithSignal)
}

/**
 * Stream-capable variant for direct slices that hand `upstreamSignal` ownership
 * to `runStrategy` (e.g., `images`), cleaning up only on pre-stream errors.
 */
export async function runDirectStreamableUpstream<T>(
  options: Omit<RunDirectUpstreamOptions, 'signal'> & { readonly request: Request },
  execute: (ctx: DirectStreamableContext) => Promise<T>,
): Promise<T> {
  const onClientAbort = options.onClientAbort
    ?? (options.requestId ? () => runtimeStore.requests.markAborted(options.requestId!) : undefined)
  if (options.request.signal.aborted) {
    onClientAbort?.()
    throw new ClientAbortError()
  }
  const upstreamSignal = createUpstreamSignalFromConfig(options.request.signal, undefined, onClientAbort)
  const target = options.target ?? getCurrentRouteTarget()
  const recovery = options.recovery ?? createRequestRecoveryRecord(options.request)
  try {
    upstreamSignal.signal.throwIfAborted()
    const resolved = options.model
      ? await resolveDirectUpstreamModel(target, options.model, {
          requestId: options.requestId,
          signal: upstreamSignal.signal,
          recovery,
        })
      : undefined
    return await execute({
      target,
      upstreamSignal,
      callContext: { signal: upstreamSignal.signal, recovery },
      effectiveModel: resolved?.effectiveModel,
    })
  }
  catch (error) {
    upstreamSignal.cleanup()
    if (options.request.signal.aborted && error instanceof DOMException && error.name === 'AbortError')
      throw new ClientAbortError()
    throw error
  }
}
