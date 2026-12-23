/**
 * Builds route-target runtimes and records whether each target can serve.
 *
 * Every runtime is allocated here so startup, dashboard registration, and the
 * device-auth flow cannot drift in how they set the target's upstream or
 * credential identity. Failures are recorded as target state instead of
 * escaping into the caller; only the M365 target degrades this way, because
 * GitHub targets keep the fail-fast startup they have always had.
 */
import type { getMscToken } from '~/clients/msc-auth'
import type { TargetKind } from '~/lib/account-routing'
import type { AccountRuntime } from '~/state/account-runtime'
import type { AuthStore } from '~/state/auth'

import { acquireM365Credential, isM365CatalogAccessDenied, markM365Unavailable } from '~/clients/m365-credential'
import { RESERVED_M365_TARGET } from '~/lib/account-routing'
import { getCachedConfig } from '~/lib/config'
import { resolveM365ProviderEndpoint } from '~/lib/provider-config'
import { createAccountRuntime, setTargetAvailability } from '~/state/account-runtime'
import { fetchM365Models, M365_MODELS } from '~/targets/m365-catalog'

export interface TargetRuntimeOptions {
  m365Endpoint?: string
  mscAuthAccount?: string
  auth?: Partial<AuthStore>
}

export interface M365InitializationDeps {
  acquireToken?: typeof getMscToken
  fetchCatalog?: typeof fetchM365Models
}

export function createTargetRuntime(
  name: string,
  kind: TargetKind,
  options: TargetRuntimeOptions = {},
): AccountRuntime {
  if (kind === 'm365') {
    const { auth = {} } = options
    const config = getCachedConfig()
    const saved = name === RESERVED_M365_TARGET
      ? config.m365
      : (config.m365Targets?.[name] ?? config.m365)
    return createAccountRuntime(name, {
      ...auth,
      upstream: 'm365',
      m365Endpoint: options.m365Endpoint ?? auth.m365Endpoint ?? saved?.endpoint,
      mscAuthAccount: options.mscAuthAccount ?? auth.mscAuthAccount,
      mscAuthUpn: auth.mscAuthUpn ?? saved?.upn,
    })
  }

  return createAccountRuntime(name, { ...options.auth, upstream: 'github' })
}

/**
 * Acquires the target's credential and catalog. A failure is recorded as an
 * unavailable target with a bounded cause; callers keep the process running.
 */
export async function initializeM365Target(
  runtime: AccountRuntime,
  deps: M365InitializationDeps = {},
): Promise<void> {
  const fetchCatalog = deps.fetchCatalog ?? fetchM365Models

  const credential = await acquireM365Credential(runtime, { acquireToken: deps.acquireToken })
  if (credential.status === 'unavailable')
    return

  try {
    const endpoint = resolveM365ProviderEndpoint(runtime.auth.m365Endpoint)
    const catalog = await fetchCatalog(credential.accessToken, endpoint).catch(async (error: unknown) => {
      if (isM365CatalogAccessDenied(error) && error.status === 401) {
        const refreshed = await acquireM365Credential(runtime, { acquireToken: deps.acquireToken, forceRefresh: true })
        if (refreshed.status === 'unavailable')
          throw new Error(refreshed.cause)
        return fetchCatalog(refreshed.accessToken, endpoint).catch(fallbackCatalog)
      }
      return fallbackCatalog(error)
    })
    runtime.models.cacheModels(catalog)
    setTargetAvailability(runtime, { status: 'ready' })
  }
  catch (error) {
    markM365Unavailable(runtime, (error as Error).message)
  }
}

function fallbackCatalog(error: unknown) {
  if (isM365CatalogAccessDenied(error))
    throw error
  return M365_MODELS
}
