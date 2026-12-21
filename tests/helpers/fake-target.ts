import type { RouteTarget, UpstreamOps } from '~/targets'
import type { ModelsResponse } from '~/types'

import { getCurrentAccountRuntime, rebindAccountTarget } from '~/state'
import { createGitHubCopilotTarget, createM365LokiTarget, createM365SbtTarget } from '~/targets'

export type TargetOpOverrides = Partial<Omit<UpstreamOps, 'images' | 'responseResources'>> & {
  images?: Partial<UpstreamOps['images']>
  responseResources?: Partial<UpstreamOps['responseResources']>
  getModels?: RouteTarget['getModels']
}

function unexpectedOp(name: string): never {
  throw new Error(`Unexpected RouteTarget operation '${name}' in test target`)
}

type MutablePartialOps = { -readonly [K in keyof UpstreamOps]?: UpstreamOps[K] }

export function createFakeRouteTarget(
  overrides: TargetOpOverrides = {},
  preset: 'copilot' | 'm365-loki' | 'm365-sbt' = 'copilot',
): RouteTarget {
  const runtime = getCurrentAccountRuntime()
  const base = preset === 'm365-sbt'
    ? createM365SbtTarget(runtime)
    : preset === 'm365-loki'
      ? createM365LokiTarget(runtime)
      : createGitHubCopilotTarget(runtime)

  const ops: MutablePartialOps = {}
  if (base.ops.messages || overrides.messages)
    ops.messages = overrides.messages ?? (() => unexpectedOp('messages'))
  if (base.ops.responses || overrides.responses)
    ops.responses = overrides.responses ?? (() => unexpectedOp('responses'))
  if (base.ops.chatCompletions || overrides.chatCompletions)
    ops.chatCompletions = overrides.chatCompletions ?? (() => unexpectedOp('chatCompletions'))
  if (base.ops.embeddings || overrides.embeddings)
    ops.embeddings = overrides.embeddings ?? (() => unexpectedOp('embeddings'))
  if (base.ops.decisions || overrides.decisions)
    ops.decisions = overrides.decisions ?? (() => unexpectedOp('decisions'))
  if (base.ops.systemOne || overrides.systemOne)
    ops.systemOne = overrides.systemOne ?? (() => unexpectedOp('systemOne'))
  if (base.ops.images || overrides.images) {
    ops.images = {
      generate: overrides.images?.generate ?? (() => unexpectedOp('images.generate')),
      edit: overrides.images?.edit ?? (() => unexpectedOp('images.edit')),
    }
  }
  if (base.ops.responseResources || overrides.responseResources) {
    ops.responseResources = {
      retrieve: overrides.responseResources?.retrieve ?? (() => unexpectedOp('responseResources.retrieve')),
      listInputItems: overrides.responseResources?.listInputItems ?? (() => unexpectedOp('responseResources.listInputItems')),
      createInputTokens: overrides.responseResources?.createInputTokens ?? (() => unexpectedOp('responseResources.createInputTokens')),
      delete: overrides.responseResources?.delete ?? (() => unexpectedOp('responseResources.delete')),
    }
  }

  return {
    ...base,
    ops,
    getModels: overrides.getModels ?? (() => Promise.resolve({ object: 'list', data: [] } satisfies ModelsResponse)),
  }
}

/**
 * Replaces the active AccountRuntime's RouteTarget ops for the current test.
 * Cumulative across calls within one test so setting two ops sequentially
 * preserves earlier overrides (restored cleanly by `rebindAccountTarget` or
 * `useRouteTestHarness`).
 */
export function stubCurrentTarget(
  overrides: TargetOpOverrides,
  preset?: 'copilot' | 'm365-loki' | 'm365-sbt',
): RouteTarget {
  const runtime = getCurrentAccountRuntime()
  const base = preset
    ? createFakeRouteTarget({}, preset)
    : runtime.target

  const ops: Partial<UpstreamOps> = {
    ...base.ops,
    ...(overrides.messages ? { messages: overrides.messages } : {}),
    ...(overrides.responses ? { responses: overrides.responses } : {}),
    ...(overrides.chatCompletions ? { chatCompletions: overrides.chatCompletions } : {}),
    ...(overrides.embeddings ? { embeddings: overrides.embeddings } : {}),
    ...(overrides.decisions ? { decisions: overrides.decisions } : {}),
    ...(overrides.systemOne ? { systemOne: overrides.systemOne } : {}),
    ...(overrides.images
      ? {
          images: {
            generate: overrides.images.generate ?? base.ops.images?.generate ?? (() => unexpectedOp('images.generate')),
            edit: overrides.images.edit ?? base.ops.images?.edit ?? (() => unexpectedOp('images.edit')),
          },
        }
      : {}),
    ...(overrides.responseResources
      ? {
          responseResources: {
            retrieve: overrides.responseResources.retrieve ?? base.ops.responseResources?.retrieve ?? (() => unexpectedOp('responseResources.retrieve')),
            listInputItems: overrides.responseResources.listInputItems ?? base.ops.responseResources?.listInputItems ?? (() => unexpectedOp('responseResources.listInputItems')),
            createInputTokens: overrides.responseResources.createInputTokens ?? base.ops.responseResources?.createInputTokens ?? (() => unexpectedOp('responseResources.createInputTokens')),
            delete: overrides.responseResources.delete ?? base.ops.responseResources?.delete ?? (() => unexpectedOp('responseResources.delete')),
          },
        }
      : {}),
  }

  const next: RouteTarget = {
    ...base,
    ops,
    getModels: overrides.getModels ?? base.getModels,
  }
  return rebindAccountTarget(runtime, next)
}
