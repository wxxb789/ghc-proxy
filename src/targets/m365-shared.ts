import type {
  ResponseDirective,
  TransportAttempt,
  TransportProtocolHooks,
  TransportRequestSpec,
  UpstreamTransportDeps,
} from './transport'
import type {
  RouteTargetMetadata,
  TargetReadiness,
} from './types'
import type { getMscToken } from '~/clients/msc-auth'
import type { ModelFallbackConfig } from '~/lib/model-resolver'
import type { M365ProviderEndpointConfig } from '~/lib/provider-config'
import type { AccountRuntime } from '~/state/account-runtime'

import { initializeM365Target } from '~/accounts/target-runtime'
import { acquireM365Credential, markM365Unavailable } from '~/clients/m365-credential'
import { M365_FALLBACKS, m365FallbackFor, m365Headers } from '~/clients/m365-upstream'
import { rejectMscToken } from '~/clients/msc-auth'
import { HTTPError } from '~/lib/error'
import { resolveM365ProviderEndpoint } from '~/lib/provider-config'
import { getTargetAvailability } from '~/state/account-runtime'
import { runtimeStore } from '~/state/runtime'

import { waitForRefresh } from './transport'

const UNSUPPORTED_BETA_RE = /anthropic-beta feature is not supported/i

export interface M365TargetDeps extends UpstreamTransportDeps {
  readonly acquireToken?: typeof getMscToken
  readonly rejectToken?: typeof rejectMscToken
}

export interface M365RequestSpec extends TransportRequestSpec {
  readonly buildHeaders?: (token: string) => Record<string, string>
}

export function m365UnavailableError(cause: string): HTTPError {
  return new HTTPError(503, {
    error: { message: `The Microsoft 365 target is unavailable: ${cause}`, type: 'invalid_request_error' },
  })
}

export function resolveM365EndpointOrThrow(runtime: AccountRuntime): M365ProviderEndpointConfig {
  try {
    return resolveM365ProviderEndpoint(runtime.auth.m365Endpoint)
  }
  catch (error) {
    throw m365UnavailableError(markM365Unavailable(runtime, (error as Error).message))
  }
}

function stripUnsupportedBetaHeader(rawHeader: string, errorBody: string): string | undefined {
  const tokens = rawHeader.split(',').map(token => token.trim()).filter(Boolean)
  if (tokens.length <= 1)
    return undefined
  const lowerBody = errorBody.toLowerCase()
  const remaining = tokens.filter(token => !lowerBody.includes(token.toLowerCase()))
  if (remaining.length > 0 && remaining.length < tokens.length)
    return remaining.join(',')
  return undefined
}

function toIso(timestamp: number | undefined): string | undefined {
  return timestamp === undefined ? undefined : new Date(timestamp).toISOString()
}

export function createM365ProtocolHooks(
  runtime: AccountRuntime,
  deps: M365TargetDeps = {},
): TransportProtocolHooks {
  const rejectToken = deps.rejectToken ?? rejectMscToken

  return {
    async prepareRequest(spec: M365RequestSpec, attempt: TransportAttempt) {
      const endpoint = resolveM365EndpointOrThrow(runtime)
      const credential = await waitForRefresh(
        acquireM365Credential(runtime, {
          acquireToken: deps.acquireToken,
          forceRefresh: attempt.retriedAuth,
          rejectedToken: attempt.rejectedToken,
        }),
        spec.call?.signal,
      )
      if (credential.status === 'unavailable')
        throw m365UnavailableError(credential.cause)

      return {
        url: `${endpoint.endpoint}${spec.path}`,
        headers: spec.buildHeaders?.(credential.accessToken) ?? m365Headers(credential.accessToken),
        redirect: 'error',
        authTokenUsed: credential.accessToken,
      }
    },

    async onErrorResponse(
      response: Response,
      spec: TransportRequestSpec,
      attempt: TransportAttempt,
      authTokenUsed: string | undefined,
      releaseSlot: () => void,
    ): Promise<ResponseDirective> {
      const signal = spec.call?.signal
      if (response.status === 401 && !attempt.retriedAuth && !signal?.aborted) {
        releaseSlot()
        await response.body?.cancel().catch(() => {})
        return {
          kind: 'retry',
          nextAttempt: {
            ...attempt,
            retriedAuth: true,
            rejectedToken: authTokenUsed,
          },
        }
      }
      if (response.status === 401 && attempt.retriedAuth && authTokenUsed)
        rejectToken(authTokenUsed)

      if (
        response.status === 400
        && !attempt.retriedWithoutBeta
        && !signal?.aborted
        && spec.extraHeaders?.['anthropic-beta']
      ) {
        const errorText = await response.text().catch(() => '')
        if (UNSUPPORTED_BETA_RE.test(errorText)) {
          releaseSlot()
          const nextBeta = stripUnsupportedBetaHeader(spec.extraHeaders['anthropic-beta'], errorText)
          const nextExtraHeaders = { ...spec.extraHeaders }
          if (nextBeta)
            nextExtraHeaders['anthropic-beta'] = nextBeta
          else
            delete nextExtraHeaders['anthropic-beta']
          const requestId = spec.call?.recovery?.requestId
          if (requestId)
            runtimeStore.requests.recordEffect(requestId, 'messages.beta_header_stripped_retry')
          return {
            kind: 'retry',
            nextSpec: {
              ...spec,
              extraHeaders: Object.keys(nextExtraHeaders).length > 0 ? nextExtraHeaders : undefined,
            },
            nextAttempt: { ...attempt, retriedWithoutBeta: true },
          }
        }
        // Keep the mapper's readable body and the runtime's BOM decoding behavior.
        if (spec.errorMapper || errorText.startsWith('\uFEFF'))
          return { kind: 'fail', response: new Response(errorText, response) }
        return { kind: 'fail', errorText }
      }

      return { kind: 'fail' }
    },
  }
}

export function createM365Metadata(
  runtime: AccountRuntime,
  protocol: 'loki' | 'sbt',
): RouteTargetMetadata {
  return {
    supportsQuota: false,
    supportsGitHubIdentity: false,
    summary() {
      let endpointUrl: string | undefined
      try {
        endpointUrl = resolveM365ProviderEndpoint(runtime.auth.m365Endpoint).endpoint
      }
      catch {
        endpointUrl = undefined
      }
      return {
        upstream: 'm365',
        protocol,
        identity: runtime.auth.mscAuthUsername ?? runtime.auth.mscAuthUpn ?? runtime.auth.mscAuthAccount,
        tenant: runtime.auth.mscAuthTenant || 'Microsoft 365',
        endpointUrl,
      }
    },
    health(modelsLoaded) {
      const copilotConfigured = Boolean(runtime.auth.copilotToken)
      const copilotExpired = runtime.auth.copilotTokenExpiresAt !== undefined
        && runtime.auth.copilotTokenExpiresAt <= Date.now()
      const copilotHealthy = copilotConfigured
        && modelsLoaded
        && !copilotExpired
        && runtime.auth.copilotTokenLastRefreshSucceeded !== false
        && getTargetAvailability(runtime)?.status !== 'unavailable'
      return {
        status: copilotHealthy ? 'ok' : 'degraded',
        github: {
          status: 'not_applicable',
          login: runtime.auth.githubLogin,
          lastValidatedAt: toIso(runtime.auth.githubValidatedAt),
          accountType: runtime.auth.accountType,
        },
        copilot: {
          status: copilotConfigured
            ? copilotHealthy ? 'ok' : 'degraded'
            : 'missing',
          modelsLoaded,
          expiresAt: toIso(runtime.auth.copilotTokenExpiresAt),
          lastRefreshAt: toIso(runtime.auth.copilotTokenLastRefreshAt),
          lastRefreshSucceeded: runtime.auth.copilotTokenLastRefreshSucceeded,
        },
      }
    },
  }
}

export function resolveM365ModelFallbacks(knownModelIds: ReadonlyArray<string>): ModelFallbackConfig {
  if (knownModelIds.length === 0)
    return M365_FALLBACKS
  return {
    claudeOpus: m365FallbackFor('claude-opus-_', knownModelIds) ?? M365_FALLBACKS.claudeOpus,
    claudeSonnet: m365FallbackFor('claude-sonnet-_', knownModelIds) ?? M365_FALLBACKS.claudeSonnet,
    claudeHaiku: m365FallbackFor('claude-haiku-_', knownModelIds) ?? M365_FALLBACKS.claudeHaiku,
  }
}

export async function ensureM365TargetReady(
  runtime: AccountRuntime,
  deps: M365TargetDeps = {},
): Promise<TargetReadiness> {
  if (getTargetAvailability(runtime)?.status !== 'unavailable')
    return { status: 'ready' }

  // A recovered broker must restore service without a restart, so an
  // unavailable target retries acquisition through the broker's single-flight
  // path before the request is refused.
  await initializeM365Target(runtime, { acquireToken: deps.acquireToken })
  const availability = getTargetAvailability(runtime)
  if (availability?.status === 'ready')
    return { status: 'ready' }
  return { status: 'unavailable', cause: availability?.cause ?? 'unknown cause' }
}
