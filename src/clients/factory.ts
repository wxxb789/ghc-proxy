import type { UpstreamRecoveryRecord, UpstreamRequestQueueOptions } from './upstream-queue'
import type { ClientConfig } from '~/clients'
import type { ModelCache } from '~/state/model-cache'
import type { RouteTarget } from '~/targets'

import consola from 'consola'
import { getVSCodeVersion } from '~/clients'
import { getOrCreateRequestCorrelation } from '~/lib/request-logger'
import { getCurrentAccountRuntime, getRequestAccountName } from '~/state'
import { getConfiguredAccountRuntimes } from '~/state/account-runtime'
import { recordGlobalQueueOptions } from '~/targets'
import { buildGitHubUrls } from './ghe-domain'

const coldModelLoads = new WeakMap<ModelCache, Promise<void>>()
let vsCodeVersionPromise: Promise<string> | undefined

export function configureUpstreamRequestQueue(
  options: Partial<UpstreamRequestQueueOptions>,
): void {
  recordGlobalQueueOptions(options)
  for (const runtime of getConfiguredAccountRuntimes())
    runtime.target.syncQueueOptions()
}

export function getClientConfig(): ClientConfig {
  const runtime = getCurrentAccountRuntime()
  const { baseUrl, apiBaseUrl } = buildGitHubUrls(runtime.auth.gheDomain)
  return {
    accountType: runtime.auth.accountType,
    upstream: runtime.auth.upstream,
    m365Endpoint: runtime.auth.m365Endpoint,
    vsCodeVersion: runtime.models.getVSCodeVersion(),
    copilotApiBase: runtime.auth.copilotApiBase,
    githubBaseUrl: baseUrl,
    githubApiBaseUrl: apiBaseUrl,
  }
}

export function createRequestRecoveryRecord(request: Request): UpstreamRecoveryRecord {
  const { requestId, callerRequestId } = getOrCreateRequestCorrelation(request)
  return {
    requestId,
    accountName: getRequestAccountName(request),
    ...(callerRequestId ? { callerRequestId } : {}),
    callerSignal: request.signal,
    retryCount: 0,
  }
}

async function waitForColdModelLoad(load: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await load.catch(() => {})
    return
  }

  signal.throwIfAborted()
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const onAbort = () => reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  void load.then(resolve, () => resolve())
  try {
    await promise
    signal.throwIfAborted()
  }
  finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export async function cacheModels(
  target?: Pick<RouteTarget, 'getModels'>,
  options: { signal?: AbortSignal, recovery?: UpstreamRecoveryRecord } = {},
): Promise<void> {
  const runtime = getCurrentAccountRuntime()
  const { models } = runtime
  const activeTarget = target ?? runtime.target
  if (models.getModels()?.data.length) {
    const response = await activeTarget.getModels(options)
    models.cacheModels(response)
    return
  }

  let pending = coldModelLoads.get(models)
  while (pending) {
    await waitForColdModelLoad(pending, options.signal)
    if (models.getModels()?.data.length)
      return
    pending = coldModelLoads.get(models)
  }

  options.signal?.throwIfAborted()
  const load = activeTarget.getModels(options).then((response) => {
    models.cacheModels(response)
  }).finally(() => coldModelLoads.delete(models))
  coldModelLoads.set(models, load)
  await load
}

export async function cacheVSCodeVersion() {
  const { models } = getCurrentAccountRuntime()
  const response = await (vsCodeVersionPromise ??= getVSCodeVersion().catch((error) => {
    vsCodeVersionPromise = undefined
    throw error
  }))
  models.setVSCodeVersion(response)
  consola.debug(`Using VSCode version: ${response}`)
}
