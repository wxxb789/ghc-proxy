import type { ExecutionResult } from '~/lib/execution-strategy'
import type { FallbackEligibility } from '~/pipeline/fallback-eligibility'
import type { PipelineConfig } from '~/pipeline/runner'

import { afterEach, beforeEach } from 'bun:test'

import { TerminalUpstreamRecoveryError } from '~/clients/upstream-queue'
import { StrategyRegistry } from '~/dispatch'
import { HTTPError } from '~/lib/error'
import { runtimeStore } from '~/state'
import { clearConfig, restoreStateSnapshot, saveStateSnapshot, setupDefaultTestState } from '../helpers'

export interface SimplePayload {
  model: string
  messages: Array<{ role: string, content: string }>
}

export type PipelineRecovery = ConstructorParameters<typeof TerminalUpstreamRecoveryError>[1]

export const acceptFallbackTarget = (): FallbackEligibility => ({ ok: true })

export function usePipelineTestHarness(): void {
  const originalState = saveStateSnapshot()

  beforeEach(() => {
    setupDefaultTestState()
    clearConfig()
  })

  afterEach(() => {
    restoreStateSnapshot(originalState)
    clearConfig()
    runtimeStore.requests.reset()
  })
}

export function observeRequest(requestedModel?: string) {
  runtimeStore.requests.reset()
  runtimeStore.requests.start({
    requestId: 'internal-request-id',
    method: 'POST',
    endpoint: '/v1/chat/completions',
    ...(requestedModel ? { requestedModel } : {}),
  })
  return () => runtimeStore.requests.snapshot().active.find(r => r.requestId === 'internal-request-id')
}

export function makeSingleRegistry<TCtx>(
  execute: (ctx: TCtx) => Promise<ExecutionResult>,
  name = 'test-strategy',
): StrategyRegistry<TCtx> {
  const registry = new StrategyRegistry<TCtx>()
  registry.register({ name, canHandle: () => true, execute })
  return registry
}

export function makeParams(
  body: SimplePayload = { model: 'source', messages: [{ role: 'user', content: 'hi' }] },
  extra: Partial<{ signal: AbortSignal, requestId: string, callerRequestId: string }> = {},
) {
  return {
    body,
    signal: new AbortController().signal,
    headers: new Headers({ 'content-type': 'application/json' }),
    requestId: 'internal-request-id',
    ...extra,
  }
}

export function makeConfig(
  overrides: Partial<PipelineConfig<SimplePayload, { payload: SimplePayload }>> = {},
): PipelineConfig<SimplePayload, { payload: SimplePayload }> {
  return {
    protocol: 'openai-chat',
    checkFallbackTarget: acceptFallbackTarget,
    strategyRegistry: makeSingleRegistry(async () => ({ kind: 'json', data: { ok: true } })),
    buildStrategyContext: ({ payload }) => ({ payload }),
    ...overrides,
  }
}

export function makeOverloadError(
  recovery: PipelineRecovery,
  message = 'source overloaded',
  headers?: Record<string, string>,
): TerminalUpstreamRecoveryError {
  return new TerminalUpstreamRecoveryError(
    new HTTPError(529, { error: { message, type: 'overloaded_error' } }, headers ? { headers } : undefined),
    recovery,
  )
}
