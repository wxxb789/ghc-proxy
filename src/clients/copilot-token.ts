/**
 * Copilot token acquisition shared by the scheduled refresher in
 * `lib/token.ts` and the on-demand refresher in `GitHubCopilotTarget`.
 *
 * This module imports `GitHubClient` directly instead of the `~/clients`
 * barrel so `copilot-client.ts` can depend on it without the
 * `lib/token.ts` → `clients/factory.ts` → `clients` cycle.
 */
import type { ClientConfig } from './types'
import type { GetCopilotTokenResponse } from '~/types'

import consola from 'consola'
import { HTTPError, isTransientUpstreamStatus } from '~/lib/error'
import { formatErrorMessage, retryWithBackoff } from '~/lib/retry'
import { GitHubClient } from './github-client'

/** Refresh this long before the reported expiry. */
const REFRESH_BUFFER_SECONDS = 60
/** Never schedule the next refresh sooner than this; `refresh_in` can be tiny. */
export const MIN_COPILOT_REFRESH_DELAY_MS = 30_000
/**
 * A failed refresh retries on this cadence. Waiting a full `refresh_in`
 * instead leaves the proxy serving an expired token for ~25 minutes after a
 * brief GitHub outage.
 */
export const COPILOT_REFRESH_RETRY_DELAY_MS = 45_000
/**
 * Concurrent 401s share one refresh. This bounds a follow-on stampede from
 * requests that were already in flight when the new token was stored.
 */
const ON_DEMAND_REFRESH_COOLDOWN_MS = 5_000

const TRAILING_SLASHES_RE = /\/+$/

/** The auth fields both `AuthStore` and the `ClientAuth` view expose. */
export interface CopilotTokenTarget {
  githubToken?: string
  copilotToken?: string
  copilotApiBase?: string
  copilotTokenExpiresAt?: number
  copilotTokenLastRefreshAt?: number
  copilotTokenLastRefreshSucceeded?: boolean
}

export interface CopilotRefreshResult {
  refreshed: boolean
  /** The upstream `refresh_in` from a successful refresh, in seconds. */
  refreshIn?: number
}

/** Delay until the next scheduled refresh for a token with this `refresh_in`. */
export function copilotRefreshDelayMs(refreshInSeconds: number): number {
  return Math.max(MIN_COPILOT_REFRESH_DELAY_MS, (refreshInSeconds - REFRESH_BUFFER_SECONDS) * 1000)
}

/**
 * Delay before the next scheduled refresh. A successful response supplies
 * the new `refresh_in`, so a short-lived token is refreshed on its own
 * schedule instead of the one computed at process start.
 */
export function nextCopilotRefreshDelayMs(result: CopilotRefreshResult): number {
  return result.refreshed && result.refreshIn !== undefined
    ? copilotRefreshDelayMs(result.refreshIn)
    : COPILOT_REFRESH_RETRY_DELAY_MS
}

export function applyCopilotTokenState(
  target: CopilotTokenTarget,
  response: GetCopilotTokenResponse,
): void {
  target.copilotToken = response.token
  target.copilotApiBase = response.endpoints?.api?.replace(TRAILING_SLASHES_RE, '')
  target.copilotTokenExpiresAt = response.expires_at * 1_000
  target.copilotTokenLastRefreshAt = Date.now()
  target.copilotTokenLastRefreshSucceeded = true
}

/** Fetch a replacement token, retrying only errors that can succeed later. */
export function requestCopilotToken(githubClient: GitHubClient): Promise<GetCopilotTokenResponse> {
  return retryWithBackoff(
    () => githubClient.getCopilotToken(),
    {
      shouldRetry: error => !(error instanceof HTTPError) || isTransientUpstreamStatus(error.status),
      onRetry: (error, attempt, delayMs) => {
        consola.warn(
          `Token refresh failed (attempt ${attempt + 1}), retrying in ${delayMs / 1000}s:`,
          formatErrorMessage(error),
        )
      },
    },
  )
}

const inFlightRefreshes = new WeakMap<object, Promise<boolean>>()
const lastRefreshAttempts = new WeakMap<object, number>()

/**
 * Refresh after the upstream rejected the current token (or it is already
 * past its expiry). All concurrent callers for one auth object share a single
 * GitHub request; a just-completed refresh is reused instead of repeated.
 *
 * Returns whether the stored token is usable for one retry.
 */
export function refreshCopilotTokenOnDemand(
  auth: CopilotTokenTarget,
  config: ClientConfig,
): Promise<boolean> {
  if (!auth.githubToken)
    return Promise.resolve(false)

  const pending = inFlightRefreshes.get(auth)
  if (pending)
    return pending

  const attemptedAt = lastRefreshAttempts.get(auth)
  if (attemptedAt !== undefined && Date.now() - attemptedAt < ON_DEMAND_REFRESH_COOLDOWN_MS) {
    return Promise.resolve(auth.copilotTokenLastRefreshSucceeded === true)
  }

  const refresh = (async () => {
    try {
      const response = await requestCopilotToken(new GitHubClient(auth, config))
      applyCopilotTokenState(auth, response)
      consola.debug('Copilot token refreshed on demand')
      return true
    }
    catch (error) {
      auth.copilotTokenLastRefreshAt = Date.now()
      auth.copilotTokenLastRefreshSucceeded = false
      consola.warn('On-demand Copilot token refresh failed:', formatErrorMessage(error))
      return false
    }
    finally {
      // Start the cooldown when the attempt finishes, not when it starts: a
      // retrying refresh can run longer than the cooldown itself.
      lastRefreshAttempts.set(auth, Date.now())
      inFlightRefreshes.delete(auth)
    }
  })()
  inFlightRefreshes.set(auth, refresh)
  return refresh
}
