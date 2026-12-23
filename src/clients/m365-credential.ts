import type { AccountRuntime } from '~/state/account-runtime'

import { HTTPError } from '~/lib/error'
import {
  activateBuiltInMicrosoftProviderDefaults,
  isMicrosoftTenantIdentity,
  resolveM365ProviderEndpoint,
} from '~/lib/provider-config'
import { setTargetAvailability } from '~/state/account-runtime'

import { getMscToken } from './msc-auth'

export type M365CredentialResult
  = | { status: 'ready', accessToken: string }
    | { status: 'unavailable', cause: string }

interface M365CredentialOptions {
  acquireToken?: typeof getMscToken
  forceRefresh?: boolean
  rejectedToken?: string
}

export async function acquireM365Credential(
  runtime: AccountRuntime,
  { acquireToken = getMscToken, forceRefresh = false, rejectedToken }: M365CredentialOptions = {},
): Promise<M365CredentialResult> {
  try {
    if (isMicrosoftTenantIdentity({
      account: runtime.auth.mscAuthAccount,
      upn: runtime.auth.mscAuthUpn ?? runtime.auth.mscAuthUsername,
      tenantId: runtime.auth.mscAuthTenant,
    })) {
      activateBuiltInMicrosoftProviderDefaults()
    }
    const { clientId, scope, tenantId } = resolveM365ProviderEndpoint(runtime.auth.m365Endpoint)
    const credential = await acquireToken({
      clientId,
      scope,
      tenantId,
      account: runtime.auth.mscAuthAccount,
      upn: runtime.auth.mscAuthUpn,
      forceRefresh,
      rejectedToken,
    })
    runtime.auth.copilotToken = credential.accessToken
    runtime.auth.copilotTokenExpiresAt = credential.expiresOn.getTime()
    runtime.auth.copilotTokenLastRefreshAt = Date.now()
    runtime.auth.copilotTokenLastRefreshSucceeded = true
    runtime.auth.mscAuthUsername = credential.username
    runtime.auth.mscAuthTenant = credential.tenant
    if (isMicrosoftTenantIdentity({
      account: credential.homeAccountId,
      upn: credential.username,
      tenantId: credential.tenant,
    })) {
      activateBuiltInMicrosoftProviderDefaults()
    }
    return { status: 'ready', accessToken: credential.accessToken }
  }
  catch (error) {
    return { status: 'unavailable', cause: markM365Unavailable(runtime, (error as Error).message) }
  }
}

export function markM365Unavailable(runtime: AccountRuntime, message: string): string {
  runtime.auth.copilotTokenLastRefreshSucceeded = false
  const cause = message.slice(0, 400)
  setTargetAvailability(runtime, { status: 'unavailable', cause })
  return cause
}

/** A catalog 401/403 is an authorization failure, not a discovery outage. */
export function isM365CatalogAccessDenied(error: unknown): error is HTTPError {
  return error instanceof HTTPError && (error.status === 401 || error.status === 403)
}
