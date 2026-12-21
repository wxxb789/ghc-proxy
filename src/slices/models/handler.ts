import type { UpstreamRecoveryRecord } from '~/clients/upstream-queue'
import type { RouteTarget } from '~/targets'

import { cacheModels } from '~/clients/factory'
import { withUpstreamSignal } from '~/lib/upstream-signal'
import { getCurrentRouteTarget, modelCache } from '~/state'

/**
 * Core handler for listing models.
 *
 * `target` is an injection seam for tests; production callers omit it.
 */
export async function handleModelsCore(
  target?: RouteTarget,
  recovery?: UpstreamRecoveryRecord,
  signal?: AbortSignal,
  onClientAbort?: () => void,
): Promise<object> {
  if (!modelCache.getModels()) {
    const activeTarget = target ?? getCurrentRouteTarget()
    if (signal) {
      await withUpstreamSignal(signal, onClientAbort, upstreamSignal =>
        cacheModels(activeTarget, { signal: upstreamSignal, recovery }))
    }
    else {
      await cacheModels(activeTarget, { recovery })
    }
  }

  const cached = modelCache.getModels()
  const models = cached?.data.map(model => ({
    id: model.id,
    object: 'model',
    type: 'model',
    created: 0, // No date available from source
    created_at: new Date(0).toISOString(), // No date available from source
    owned_by: model.vendor,
    display_name: model.name,
  }))

  return {
    object: 'list',
    data: models,
    has_more: false,
  }
}
