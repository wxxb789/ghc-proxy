import type { UpstreamRequestQueue, UpstreamRequestQueueOptions } from './upstream-queue'

import { getConfiguredAccountRuntimes } from '~/state/account-runtime'
import { createDefaultUpstreamRequestQueue } from './upstream-queue'

const lastDefinedQueueOptions: Record<keyof UpstreamRequestQueueOptions, { revision: number, value: number } | undefined> = {
  concurrency: undefined,
  maxRetries: undefined,
  baseDelayMs: undefined,
  maxDelayMs: undefined,
  maxQueueDepth: undefined,
  recoveryBudgetMs: undefined,
}
const queueOptionKeys = Object.keys(lastDefinedQueueOptions) as Array<keyof UpstreamRequestQueueOptions>

let queueOptionsRevision = 0

export interface QueueOptionsSyncState {
  revision: number
}

function queueOptionUpdatesSince(revision: number): Partial<UpstreamRequestQueueOptions> {
  const updates: Partial<UpstreamRequestQueueOptions> = {}
  for (const key of queueOptionKeys) {
    const update = lastDefinedQueueOptions[key]
    if (update && update.revision > revision)
      updates[key] = update.value
  }
  return updates
}

export function createTrackedAccountQueue(
  createQueue: (options: Partial<UpstreamRequestQueueOptions>) => UpstreamRequestQueue = createDefaultUpstreamRequestQueue,
): { queue: UpstreamRequestQueue, syncState: QueueOptionsSyncState } {
  const revision = queueOptionsRevision
  return {
    queue: createQueue(queueOptionUpdatesSince(0)),
    syncState: { revision },
  }
}

export function syncTrackedQueue(
  queue: UpstreamRequestQueue,
  syncState: QueueOptionsSyncState,
): void {
  if (syncState.revision === queueOptionsRevision)
    return
  const updates = queueOptionUpdatesSince(syncState.revision)
  syncState.revision = queueOptionsRevision
  queue.updateOptions(updates)
}

export function configureUpstreamRequestQueue(
  options: Partial<UpstreamRequestQueueOptions>,
): void {
  queueOptionsRevision++
  for (const key of queueOptionKeys) {
    const value = options[key]
    if (value != null)
      lastDefinedQueueOptions[key] = { revision: queueOptionsRevision, value }
  }
  for (const runtime of getConfiguredAccountRuntimes())
    runtime.target.syncQueueOptions()
}
