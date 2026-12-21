/**
 * Dashboard projection and mutations for the M365 route target.
 *
 * The projection reads the manager's committed routing snapshot and the
 * process-local availability registry, so it reports the target even when the
 * dashboard is opened on a GitHub hostname. Broker listing is an explicit
 * probe action rather than part of the read path, so Live polling never calls WAM.
 */
import type { M365DashboardState, M365ProbeResponse, M365RoutingRow } from './contract'
import type { RoutedAccountDescriptor } from '~/accounts/descriptor'
import type { AccountManagementSnapshot } from '~/accounts/manager'

import process from 'node:process'

import { listMscAccounts, MscAuthError } from '~/clients/msc-auth'
import { RESERVED_M365_TARGET } from '~/lib/account-routing'
import { getCachedConfig } from '~/lib/config'
import { getM365ProviderEndpoints, resolveM365ProviderEndpoint } from '~/lib/provider-config'
import { getRoutingTargets, getTargetAvailability } from '~/state/account-runtime'
import { MESSAGES_ENDPOINT } from '~/state/model-cache'

export type M365Readiness = Omit<M365ProbeResponse, 'schemaVersion' | 'generatedAt'>

export interface M365AccountSnapshotSource {
  getAccountSnapshot: () => AccountManagementSnapshot
}

export interface M365DashboardOptions {
  manager?: M365AccountSnapshotSource
  serverPort?: number
}

function routingRows(targets: readonly RoutedAccountDescriptor[]): M365RoutingRow[] {
  return targets.map(account => ({
    target: account.name,
    hostname: account.hostname,
    kind: account.runtime.auth.upstream,
    isDefault: account.isDefault,
  }))
}

function baseUrlFor(hostname: string, port: number | undefined): string {
  return port === undefined ? `http://${hostname}` : `http://${hostname}:${port}`
}

function getTargets(manager?: M365AccountSnapshotSource) {
  return manager ? manager.getAccountSnapshot().accounts : getRoutingTargets()
}

export function getM365DashboardEndpoint(manager?: M365AccountSnapshotSource) {
  const target = getTargets(manager).find(account => account.name === RESERVED_M365_TARGET)
  return resolveM365ProviderEndpoint(target ? target.runtime.auth.m365Endpoint : getCachedConfig().m365?.endpoint)
}

export function getM365DashboardState(
  options: M365DashboardOptions = {},
): M365DashboardState {
  const manager = options.manager
  let onboarding: M365DashboardState['onboarding'] = manager
    ? { status: 'available' }
    : {
        status: 'unavailable',
        reason: 'This process was started without account management.',
      }

  // The manager's snapshot is the committed table when one exists; otherwise
  // the process-wide routing table is.
  const targets = getTargets(manager)
  const routing = routingRows(targets)
  const target = targets.find(account => account.name === RESERVED_M365_TARGET)
  const selected = target ? target.runtime.auth.m365Endpoint : getCachedConfig().m365?.endpoint
  const endpoints = getM365ProviderEndpoints().map(config => config.endpoint)
  let endpoint: string | undefined
  let protocol: M365DashboardState['protocol']
  let configFailure: M365DashboardState['availability']
  try {
    const config = resolveM365ProviderEndpoint(selected)
    endpoint = config.endpoint
    protocol = config.protocol
  }
  catch (error) {
    const cause = (error as Error).message
    configFailure = { status: 'unavailable', cause }
    if (!endpoints.length)
      onboarding = { status: 'unavailable', reason: cause }
  }

  if (!target) {
    return {
      registered: false,
      endpoint,
      protocol,
      endpoints,
      modelCount: 0,
      models: [],
      availability: configFailure,
      routing,
      onboarding,
    }
  }

  const modelIds = target.runtime.models.getModelIds()
  // The snippet configures an Anthropic client, so it names a native Messages
  // model even when the gateway lists a Responses model first.
  const clientModel = target.runtime.models.getModels()?.data.find(model => model.supported_endpoints?.includes(MESSAGES_ENDPOINT))?.id
  return {
    registered: true,
    endpoint,
    protocol,
    endpoints,
    hostname: target.hostname,
    account: target.runtime.auth.mscAuthAccount ?? getCachedConfig().m365?.account,
    username: target.runtime.auth.mscAuthUsername ?? target.runtime.auth.mscAuthUpn,
    tenant: target.runtime.auth.mscAuthTenant,
    tokenExpiresAt: target.runtime.auth.copilotTokenExpiresAt
      ? new Date(target.runtime.auth.copilotTokenExpiresAt).toISOString()
      : undefined,
    modelCount: modelIds.length,
    models: modelIds,
    availability: configFailure ?? getTargetAvailability(target.runtime),
    routing,
    client: {
      baseUrl: baseUrlFor(target.hostname, options.serverPort),
      model: clientModel ?? modelIds[0] ?? 'claude-opus-5.5',
    },
    onboarding,
  }
}

export async function probeM365Readiness(manager?: M365AccountSnapshotSource): Promise<M365Readiness> {
  let endpoint
  try {
    endpoint = getM365DashboardEndpoint(manager)
  }
  catch (error) {
    return {
      platformSupported: process.platform === 'win32',
      brokerAvailable: false,
      failedStep: 'configuration',
      error: (error as Error).message.slice(0, 400),
    }
  }

  try {
    const accounts = await listMscAccounts(endpoint)
    return {
      platformSupported: true,
      brokerAvailable: true,
      accountCount: accounts.length,
      accounts,
    }
  }
  catch (error) {
    const code = error instanceof MscAuthError ? error.code : 'accounts'
    const failedStep = code === 'token' ? 'accounts' : code
    return {
      platformSupported: failedStep !== 'platform',
      brokerAvailable: failedStep === 'accounts',
      failedStep,
      error: (error as Error).message.slice(0, 400),
    }
  }
}
