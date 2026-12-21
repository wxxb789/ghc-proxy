import type { CompiledAccountRouting } from '~/lib/account-routing'
import type { RouteTarget, RouteTargetFactoryDeps } from '~/targets'

import { AsyncLocalStorage } from 'node:async_hooks'

import { resolveAccountName } from '~/lib/account-routing'
import { createRouteTarget } from '~/targets/factory'

import { AuthStore, authStore as legacyAuthStore } from './auth'
import { modelCache as legacyModelCache, ModelCache } from './model-cache'
import { rateLimiter as legacyRateLimiter, RateLimiter } from './rate-limiter'
import {
  createResponsesEmulatorState,
  responsesEmulatorState as legacyResponsesEmulatorState,
} from './responses-emulator-state'

export interface TargetAvailability {
  status: 'ready' | 'unavailable'
  cause?: string
  updatedAt: number
}

export interface AccountRuntime {
  readonly name: string
  auth: AuthStore
  models: ModelCache
  rateLimiter: RateLimiter
  responsesEmulator: ReturnType<typeof createResponsesEmulatorState>
  /** Whether this target can serve; owned by the runtime so a replaced target cannot leak state. */
  availability?: TargetAvailability
  /** Stable route-target adapter owning this account's queue, admission policy, and upstream ops. */
  target: RouteTarget
}

function attachLazyTarget(runtime: AccountRuntime, deps?: RouteTargetFactoryDeps): AccountRuntime {
  let bound: RouteTarget | undefined
  Object.defineProperty(runtime, 'target', {
    configurable: true,
    enumerable: true,
    get(): RouteTarget {
      return bound ??= createRouteTarget(runtime, deps)
    },
    set(next: RouteTarget) {
      bound = next
    },
  })
  return runtime
}

const legacyRuntime = attachLazyTarget({
  name: 'default',
  auth: legacyAuthStore,
  models: legacyModelCache,
  rateLimiter: legacyRateLimiter,
  responsesEmulator: legacyResponsesEmulatorState,
} as AccountRuntime)

const accountContext = new AsyncLocalStorage<AccountRuntime>()
const requestAccounts = new WeakMap<Request, string>()

let accountRuntimes = new Map([[legacyRuntime.name, legacyRuntime]])
let defaultRuntime = legacyRuntime
let routing: CompiledAccountRouting | undefined

function contextualProxy<T extends object>(
  legacyTarget: T,
  select: (runtime: AccountRuntime) => T,
): T {
  return new Proxy(legacyTarget, {
    get(_target, property) {
      const selected = select(getCurrentAccountRuntime())
      const value = Reflect.get(selected, property, selected) as unknown
      return typeof value === 'function' ? value.bind(selected) : value
    },
    set(_target, property, value) {
      const selected = select(getCurrentAccountRuntime())
      return Reflect.set(selected, property, value, selected)
    },
  })
}

export const authStore = contextualProxy(legacyAuthStore, runtime => runtime.auth)
export const modelCache = contextualProxy(legacyModelCache, runtime => runtime.models)
export const rateLimiter = contextualProxy(legacyRateLimiter, runtime => runtime.rateLimiter)
export const responsesEmulatorState = contextualProxy(
  legacyResponsesEmulatorState,
  runtime => runtime.responsesEmulator,
)

export function createAccountRuntime(
  name: string,
  authValues: Partial<AuthStore> = {},
  targetDeps?: RouteTargetFactoryDeps,
): AccountRuntime {
  const auth = Object.assign(new AuthStore(), authValues)
  return attachLazyTarget({
    name,
    auth,
    models: new ModelCache(),
    rateLimiter: new RateLimiter(),
    responsesEmulator: createResponsesEmulatorState(),
  } as AccountRuntime, targetDeps)
}

export function rebindAccountTarget(
  runtime: AccountRuntime,
  targetOrDeps?: RouteTarget | RouteTargetFactoryDeps,
): RouteTarget {
  const next = targetOrDeps && 'ops' in targetOrDeps
    ? targetOrDeps
    : createRouteTarget(runtime, targetOrDeps)
  runtime.target = next
  return next
}

export function aliasLegacyAccountRuntime(name: string): AccountRuntime {
  const aliased = {
    name,
    auth: legacyRuntime.auth,
    models: legacyRuntime.models,
    rateLimiter: legacyRuntime.rateLimiter,
    responsesEmulator: legacyRuntime.responsesEmulator,
  } as AccountRuntime
  Object.defineProperty(aliased, 'target', {
    configurable: true,
    enumerable: true,
    get: () => legacyRuntime.target,
    set: (next: RouteTarget) => {
      legacyRuntime.target = next
    },
  })
  return aliased
}

export function configureAccountRuntimes(
  nextRouting: CompiledAccountRouting,
  runtimes: Iterable<AccountRuntime>,
): void {
  const nextRuntimes = new Map(
    Array.from(runtimes, runtime => [runtime.name, runtime] as const),
  )
  if (nextRuntimes.size === 0) {
    throw new Error('At least one account runtime is required.')
  }
  const nextDefault = nextRuntimes.get(nextRouting.defaultAccount)
  if (!nextDefault) {
    throw new Error(
      `No runtime exists for default account ${JSON.stringify(nextRouting.defaultAccount)}.`,
    )
  }

  for (const accountName of nextRouting.hostnames.values()) {
    if (!nextRuntimes.has(accountName)) {
      throw new Error(`No runtime exists for account ${JSON.stringify(accountName)}.`)
    }
  }

  accountRuntimes = nextRuntimes
  defaultRuntime = nextDefault
  routing = nextRouting
  for (const runtime of nextRuntimes.values())
    runtime.target.syncQueueOptions()
}

export function setTargetAvailability(
  runtime: AccountRuntime,
  next: { status: 'ready' | 'unavailable', cause?: string },
): void {
  runtime.availability = { ...next, updatedAt: Date.now() }
}

export function getTargetAvailability(
  runtime: AccountRuntime,
): TargetAvailability | undefined {
  return runtime.availability
}

export function isM365OnlyRouting(): boolean {
  if (!routing || routing.kinds.size === 0)
    return false
  return Array.from(routing.kinds.values()).every(kind => kind === 'm365')
}

export function resetAccountRuntimes(): void {
  for (const runtime of accountRuntimes.values()) {
    if (runtime !== legacyRuntime) {
      runtime.responsesEmulator.clear()
      runtime.rateLimiter.reset()
    }
  }
  attachLazyTarget(legacyRuntime)
  disableAccountRouting()
  accountContext.disable()
}

export function disableAccountRouting(): void {
  accountRuntimes = new Map([[legacyRuntime.name, legacyRuntime]])
  defaultRuntime = legacyRuntime
  routing = undefined
  legacyRuntime.target.syncQueueOptions()
}

export function getConfiguredAccountRuntimes(): Iterable<AccountRuntime> {
  return accountRuntimes.values()
}

export interface RoutingTargetView {
  name: string
  hostname: string
  runtime: AccountRuntime
  isDefault: boolean
}

/** Committed targets with their hostnames, for projections without an account manager. */
export function getRoutingTargets(): RoutingTargetView[] {
  if (!routing)
    return []
  const hostnames = new Map<string, string>()
  for (const [hostname, name] of routing.hostnames)
    hostnames.set(name, hostname)

  const views: RoutingTargetView[] = []
  for (const [name, runtime] of accountRuntimes) {
    const hostname = hostnames.get(name)
    if (hostname === undefined)
      continue
    views.push({ name, hostname, runtime, isDefault: name === routing.defaultAccount })
  }
  return views
}

export function getCurrentAccountRuntime(): AccountRuntime {
  return accountContext.getStore() ?? defaultRuntime
}

export function getCurrentRouteTarget(): RouteTarget {
  return getCurrentAccountRuntime().target
}

export function getCurrentAccountName(): string {
  return getCurrentAccountRuntime().name
}

export function getCurrentRoutedAccountName(): string | undefined {
  return routing ? getCurrentAccountName() : undefined
}

export function runWithAccountRuntime<T>(
  runtime: AccountRuntime,
  callback: () => T,
): T {
  return accountContext.run(runtime, callback)
}

export function resolveRequestAccountRuntime(request: Request): AccountRuntime | undefined {
  if (!routing)
    return defaultRuntime

  const accountName = resolveAccountName(routing, new URL(request.url).hostname)
  if (!accountName)
    return undefined
  const runtime = accountRuntimes.get(accountName)
  if (!runtime)
    return undefined

  requestAccounts.set(request, runtime.name)
  return runtime
}

export function getRequestAccountName(request: Request): string | undefined {
  return requestAccounts.get(request)
}
