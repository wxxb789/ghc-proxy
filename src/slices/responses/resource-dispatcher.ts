import type { CapiRequestContext } from '~/core/capi/types'
import type { RouteTarget } from '~/targets'
import type { UpstreamRecoveryRecord } from '~/targets/upstream-queue'

import type { ResponseInputItemsListParams, ResponseRetrieveParams, ResponsesInputTokensPayload } from '~/types'
import { resolveModelOrThrow } from '~/lib/error'
import { configStore, getCurrentRouteTarget } from '~/state'
import { requireOp } from '~/targets'
import {
  deleteStoredResponseOrThrow,
  estimateEmulatorInputTokens,
  getStoredResponseOrThrow,
  listStoredInputItemsOrThrow,
} from './emulator'

export interface ResourceRequestOptions {
  signal?: AbortSignal
  requestContext?: Partial<CapiRequestContext>
}

export interface ResourceDispatcher {
  retrieve: (responseId: string, params?: ResponseRetrieveParams, options?: ResourceRequestOptions) => Promise<unknown>
  listInputItems: (responseId: string, params?: ResponseInputItemsListParams, options?: ResourceRequestOptions) => Promise<unknown>
  createInputTokens: (payload: ResponsesInputTokensPayload, options?: ResourceRequestOptions) => Promise<unknown>
  delete: (responseId: string, options?: ResourceRequestOptions) => Promise<unknown>
}

class EmulatorResourceDispatcher implements ResourceDispatcher {
  retrieve(responseId: string): Promise<unknown> {
    return Promise.resolve(getStoredResponseOrThrow(responseId))
  }

  listInputItems(responseId: string, params?: ResponseInputItemsListParams): Promise<unknown> {
    return Promise.resolve(listStoredInputItemsOrThrow(responseId, params))
  }

  async createInputTokens(payload: ResponsesInputTokensPayload): Promise<unknown> {
    const model = payload.model ?? ''
    const selectedModel = resolveModelOrThrow(model)
    return estimateEmulatorInputTokens(payload, selectedModel)
  }

  delete(responseId: string): Promise<unknown> {
    return Promise.resolve(deleteStoredResponseOrThrow(responseId))
  }
}

class UpstreamResourceDispatcher implements ResourceDispatcher {
  private readonly target: RouteTarget
  private readonly recovery: UpstreamRecoveryRecord | undefined

  constructor(target: RouteTarget, recovery?: UpstreamRecoveryRecord) {
    this.target = target
    this.recovery = recovery
  }

  retrieve(responseId: string, params?: ResponseRetrieveParams, options?: ResourceRequestOptions): Promise<unknown> {
    return requireOp(this.target, 'responseResources').retrieve(responseId, params, { ...options, recovery: this.recovery })
  }

  listInputItems(responseId: string, params?: ResponseInputItemsListParams, options?: ResourceRequestOptions): Promise<unknown> {
    return requireOp(this.target, 'responseResources').listInputItems(responseId, params, { ...options, recovery: this.recovery })
  }

  createInputTokens(payload: ResponsesInputTokensPayload, options?: ResourceRequestOptions): Promise<unknown> {
    return requireOp(this.target, 'responseResources').createInputTokens({ ...payload, store: false }, { ...options, recovery: this.recovery })
  }

  delete(responseId: string, options?: ResourceRequestOptions): Promise<unknown> {
    return requireOp(this.target, 'responseResources').delete(responseId, { ...options, recovery: this.recovery })
  }
}

/**
 * Build the dispatcher backing the `/responses/{id}` resource routes.
 *
 * `target` is an injection seam for tests; production callers omit it and use
 * the active route target.
 */
export function createResourceDispatcher(
  target?: RouteTarget,
  recovery?: UpstreamRecoveryRecord,
): ResourceDispatcher {
  return configStore.isEmulatorEnabled()
    ? new EmulatorResourceDispatcher()
    : new UpstreamResourceDispatcher(target ?? getCurrentRouteTarget(), recovery)
}
