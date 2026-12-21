import type { GitHubCopilotTargetDeps } from './github-copilot'
import type { M365TargetDeps } from './m365-shared'
import type { RouteTarget } from './types'
import type { AccountRuntime } from '~/state/account-runtime'

import { resolveM365ProviderEndpoint } from '~/lib/provider-config'

import { createGitHubCopilotTarget } from './github-copilot'
import { createM365LokiTarget } from './m365-loki'
import { createM365SbtTarget } from './m365-sbt'

export type RouteTargetFactoryDeps = GitHubCopilotTargetDeps & M365TargetDeps

export function createRouteTarget(
  runtime: AccountRuntime,
  deps?: RouteTargetFactoryDeps,
): RouteTarget {
  if (runtime.auth.upstream !== 'm365')
    return createGitHubCopilotTarget(runtime, deps)

  try {
    const endpoint = resolveM365ProviderEndpoint(runtime.auth.m365Endpoint)
    if (endpoint.protocol === 'sbt')
      return createM365SbtTarget(runtime, deps)
  }
  catch {
    // Missing or invalid provider-config: bind Loki target so admission gates
    // and readiness recovery surface the config error cleanly as 503.
  }

  return createM365LokiTarget(runtime, deps)
}
