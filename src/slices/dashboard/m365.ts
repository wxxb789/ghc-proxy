/**
 * Dashboard projection and mutations for the M365 route target.
 *
 * The projection reads the manager's committed routing snapshot and the
 * process-local availability registry, so it reports the target even when the
 * dashboard is opened on a GitHub hostname. Broker listing is an explicit
 * probe action rather than part of the read path, so Live polling never calls WAM.
 */
import type { M365DashboardState, M365ProbeResponse, M365RoutingRow, M365TargetSummary } from './contract'
import type { RoutedAccountDescriptor } from '~/accounts/descriptor'
import type { AccountManagementSnapshot } from '~/accounts/manager'

import process from 'node:process'

import { listMscAccounts, MscAuthError } from '~/clients/msc-auth'
import { RESERVED_M365_TARGET } from '~/lib/account-routing'
import { getCachedConfig } from '~/lib/config'
import {
  activateBuiltInMicrosoftProviderDefaults,
  getBuiltInMicrosoftProbeConfig,
  getM365ProviderEndpoints,
  isMicrosoftTenantIdentity,
  resolveM365ProviderEndpoint,
} from '~/lib/provider-config'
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

export function getM365DashboardEndpoint(
  manager?: M365AccountSnapshotSource,
  selectedEndpoint?: string,
) {
  if (selectedEndpoint)
    return resolveM365ProviderEndpoint(selectedEndpoint)
  const targets = getTargets(manager)
  const target = targets.find(account => account.name === RESERVED_M365_TARGET)
    ?? targets.find(account => account.runtime.auth.upstream === 'm365')
  return resolveM365ProviderEndpoint(target ? target.runtime.auth.m365Endpoint : getCachedConfig().m365?.endpoint)
}

function projectM365Target(
  target: RoutedAccountDescriptor,
  serverPort: number | undefined,
): M365TargetSummary {
  let endpoint: string | undefined
  let protocol: M365TargetSummary['protocol']
  let configFailure: M365TargetSummary['availability']
  try {
    const config = resolveM365ProviderEndpoint(target.runtime.auth.m365Endpoint)
    endpoint = config.endpoint
    protocol = config.protocol
  }
  catch (error) {
    configFailure = { status: 'unavailable', cause: (error as Error).message }
  }

  const modelIds = target.runtime.models.getModelIds()
  const clientModel = target.runtime.models.getModels()?.data.find(model => model.supported_endpoints?.includes(MESSAGES_ENDPOINT))?.id
  const savedAccount = target.name === RESERVED_M365_TARGET
    ? getCachedConfig().m365?.account
    : getCachedConfig().m365Targets?.[target.name]?.account

  return {
    name: target.name,
    hostname: target.hostname,
    isDefault: target.isDefault,
    endpoint,
    protocol,
    account: target.runtime.auth.mscAuthAccount ?? savedAccount,
    username: target.runtime.auth.mscAuthUsername ?? target.runtime.auth.mscAuthUpn,
    tenant: target.runtime.auth.mscAuthTenant,
    tokenExpiresAt: target.runtime.auth.copilotTokenExpiresAt
      ? new Date(target.runtime.auth.copilotTokenExpiresAt).toISOString()
      : undefined,
    modelCount: modelIds.length,
    models: modelIds,
    availability: configFailure ?? getTargetAvailability(target.runtime),
    client: {
      baseUrl: baseUrlFor(target.hostname, serverPort),
      model: clientModel ?? modelIds[0] ?? 'claude-opus-5.5',
    },
  }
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
  const m365Descriptors = targets.filter(account => account.runtime.auth.upstream === 'm365')
  const primaryTarget = m365Descriptors.find(account => account.name === RESERVED_M365_TARGET)
    ?? m365Descriptors[0]
  const selected = primaryTarget ? primaryTarget.runtime.auth.m365Endpoint : getCachedConfig().m365?.endpoint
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
    if (!endpoints.length && !getBuiltInMicrosoftProbeConfig())
      onboarding = { status: 'unavailable', reason: cause }
  }

  const projectedTargets = m365Descriptors.map(descriptor => projectM365Target(descriptor, options.serverPort))

  if (!primaryTarget) {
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
      targets: [],
    }
  }

  const primary = projectedTargets.find(item => item.name === primaryTarget.name) ?? projectedTargets[0]!
  return {
    registered: true,
    endpoint: primary.endpoint ?? endpoint,
    protocol: primary.protocol ?? protocol,
    endpoints,
    hostname: primary.hostname,
    account: primary.account,
    username: primary.username,
    tenant: primary.tenant,
    tokenExpiresAt: primary.tokenExpiresAt,
    modelCount: primary.modelCount,
    models: primary.models,
    availability: primary.availability ?? configFailure,
    routing,
    client: primary.client,
    onboarding,
    targets: projectedTargets,
  }
}

export async function probeM365Readiness(manager?: M365AccountSnapshotSource): Promise<M365Readiness> {
  let brokerConfig: { clientId: string, tenantId: string } | undefined
  let configError: string | undefined
  try {
    brokerConfig = getM365DashboardEndpoint(manager)
  }
  catch (error) {
    configError = (error as Error).message.slice(0, 400)
    brokerConfig = getBuiltInMicrosoftProbeConfig()
  }
  if (!brokerConfig) {
    return {
      platformSupported: process.platform === 'win32',
      brokerAvailable: false,
      failedStep: 'configuration',
      error: configError ?? 'M365 provider is not configured.',
    }
  }

  try {
    const accounts = await listMscAccounts(brokerConfig)
    if (accounts.some(account => isMicrosoftTenantIdentity({
      upn: account.upn,
      account: account.homeAccountId,
      tenantId: account.tenantId,
    }))) {
      activateBuiltInMicrosoftProviderDefaults()
    }
    else if (configError) {
      return {
        platformSupported: true,
        brokerAvailable: true,
        failedStep: 'configuration',
        error: configError,
        accountCount: accounts.length,
        accounts,
      }
    }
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
