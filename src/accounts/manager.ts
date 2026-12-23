import type { RoutedAccountDescriptor } from './descriptor'
import type {
  AccountDeviceAuthorization,
  AuthenticatedAccount,
} from './device-auth'
import type {
  AccountManagerPaths,
  AccountManagerPersistence,
  AddAccountInput,
  M365TargetInput,
  PersistM365TargetInput,
} from './persistence'
import type {
  AccountRoutingConfig,
  CompiledAccountRouting,
} from '~/lib/account-routing'
import type { AccountRuntime } from '~/state'
import type { AuthStore } from '~/state/auth'

import { randomUUID } from 'node:crypto'
import { resetMscTokenCache } from '~/clients/msc-auth'
import {
  compileAccountRouting,
  M365_DEFAULT_HOSTNAME,
  RESERVED_M365_TARGET,
} from '~/lib/account-routing'
import { getCachedConfig } from '~/lib/config'
import { configureAccountRuntimes, disableAccountRouting } from '~/state'
import { beginAccountDeviceAuthentication } from './device-auth'
import {
  AccountManagementError,
  createAccountManagerPersistence,
  parseAccountName,
  parseGheDomain,
  parseHostname,
  parseM365TargetInput,
  persistOrFail,
} from './persistence'
import { createTargetRuntime, initializeM365Target } from './target-runtime'

export type {
  AccountManagerPaths,
  AccountManagerPersistence,
  AddAccountInput,
  M365TargetInput,
  PersistM365TargetInput,
}
export { AccountManagementError, createAccountManagerPersistence }

export interface AccountRoutingSummary {
  baseHostname: string
  defaultAccount: string
  routingEnabled: boolean
}

export interface AccountManagerDependencies {
  beginAuthentication: typeof beginAccountDeviceAuthentication
  createSessionId: () => string
  persistence: AccountManagerPersistence
}

export interface AccountManagerState {
  authDefaults?: Partial<AuthStore>
  knownAccountNames?: Iterable<string>
  refreshCleanups?: ReadonlyMap<string, () => void>
  routing: CompiledAccountRouting
  routingEnabled?: boolean
  runtimes: Iterable<AccountRuntime>
}

export interface AccountAuthenticationSession {
  accountName: string
  authorization: AccountDeviceAuthorization
  hostname: string
  id: string
  message?: string
  state: 'pending' | 'succeeded' | 'failed'
}

export interface AccountManagementSnapshot {
  accounts: RoutedAccountDescriptor[]
  routing: AccountRoutingSummary
}

interface InternalAuthenticationSession extends AccountAuthenticationSession {
  abortController: AbortController
  settled: Promise<AccountAuthenticationSession>
}

type TableCommitOptions
  = | { publish: 'in-journal', failureMessage?: string }
    | { publish: 'after-commit', failureMessage: string, warmUp?: () => Promise<void> }

const defaultDependencies: AccountManagerDependencies = {
  beginAuthentication: beginAccountDeviceAuthentication,
  createSessionId: randomUUID,
  persistence: createAccountManagerPersistence(),
}

const MAX_AUTHENTICATION_SESSIONS = 32

function shuttingDownError(): AccountManagementError {
  return new AccountManagementError('Account management is shutting down.', 503)
}

function publicSession(
  session: InternalAuthenticationSession,
): AccountAuthenticationSession {
  return {
    id: session.id,
    state: session.state,
    accountName: session.accountName,
    hostname: session.hostname,
    authorization: session.authorization,
    ...(session.message ? { message: session.message } : {}),
  }
}

function dedicatedHostnamesByAccount(
  routing: CompiledAccountRouting,
): Map<string, string> {
  const hostnames = new Map<string, string>()
  for (const [hostname, accountName] of routing.hostnames) {
    if (hostnames.has(accountName)) {
      throw new Error(
        `Dashboard account management requires exactly one dedicated hostname for account ${JSON.stringify(accountName)}.`,
      )
    }
    hostnames.set(accountName, hostname)
  }
  return hostnames
}

function routingConfig(routing: CompiledAccountRouting): AccountRoutingConfig {
  return {
    baseHostname: routing.baseHostname,
    defaultAccount: routing.defaultAccount,
    hostnames: Object.fromEntries(routing.hostnames),
  }
}

function cloneCompiledRouting(routing: CompiledAccountRouting): CompiledAccountRouting {
  return {
    baseHostname: routing.baseHostname,
    defaultAccount: routing.defaultAccount,
    hostnames: new Map(routing.hostnames),
    kinds: new Map(routing.kinds),
  }
}

function githubAccountNamesOf(runtimes: Map<string, AccountRuntime>): string[] {
  return Array.from(runtimes.values())
    .filter(runtime => runtime.auth.upstream !== 'm365')
    .map(runtime => runtime.name)
}

function m365TargetNamesOf(runtimes: Map<string, AccountRuntime>): string[] {
  return Array.from(runtimes.values())
    .filter(runtime => runtime.auth.upstream === 'm365')
    .map(runtime => runtime.name)
}

export class AccountManager {
  private readonly authenticationControllers = new Set<AbortController>()
  private readonly authenticationStarts = new Set<Promise<AccountAuthenticationSession>>()
  private readonly authDefaults: Partial<AuthStore>
  private readonly dependencies: AccountManagerDependencies
  private readonly knownAccountNames: Set<string>
  private readonly refreshCleanups = new Map<string, () => void>()
  private readonly reservedAccountNames = new Set<string>()
  private readonly reservedHostnames = new Set<string>()
  private readonly sessions = new Map<string, InternalAuthenticationSession>()
  private mutationTail: Promise<void> = Promise.resolve()
  private routing: CompiledAccountRouting
  private routingEnabled: boolean
  private runtimes: Map<string, AccountRuntime>
  private stopped = false

  constructor(
    state: AccountManagerState,
    dependencyOverrides: Partial<AccountManagerDependencies> = {},
  ) {
    this.authDefaults = { ...state.authDefaults, showToken: false }
    this.dependencies = { ...defaultDependencies, ...dependencyOverrides }
    this.routing = cloneCompiledRouting(state.routing)
    this.routingEnabled = state.routingEnabled ?? true
    this.runtimes = new Map(
      Array.from(state.runtimes, runtime => [runtime.name, runtime] as const),
    )
    this.knownAccountNames = new Set(
      state.knownAccountNames ?? this.runtimes.keys(),
    )
    for (const [name, cleanup] of state.refreshCleanups ?? []) {
      this.refreshCleanups.set(name, cleanup)
    }
    this.assertManagedRoutingInvariant()
    this.republishCommittedTable()
  }

  getAccountSnapshot(): AccountManagementSnapshot {
    const hostnames = dedicatedHostnamesByAccount(this.routing)
    const descriptors = Array.from(this.runtimes.values(), runtime => ({
      name: runtime.name,
      hostname: hostnames.get(runtime.name)!,
      isDefault: runtime.name === this.routing.defaultAccount,
      runtime,
    })).sort((left, right) => left.name.localeCompare(right.name))
    return {
      accounts: descriptors,
      routing: this.getRoutingSummary(),
    }
  }

  getRoutingSummary(): AccountRoutingSummary {
    return {
      baseHostname: this.routing.baseHostname,
      defaultAccount: this.routing.defaultAccount,
      routingEnabled: this.routingEnabled,
    }
  }

  async bootstrapAccountRouting(rawHostname: string): Promise<void> {
    this.assertRunning()
    const hostname = parseHostname(rawHostname)
    await this.runMutation(async () => {
      this.assertRunning()
      if (this.routingEnabled) {
        throw new AccountManagementError('Named-account routing is already enabled.', 409)
      }
      if (hostname === this.routing.baseHostname) {
        throw new AccountManagementError(
          'A dedicated account hostname must differ from the base hostname.',
          400,
        )
      }

      const nextConfig: AccountRoutingConfig = {
        baseHostname: this.routing.baseHostname,
        defaultAccount: this.routing.defaultAccount,
        hostnames: { [hostname]: this.routing.defaultAccount },
      }
      const nextRouting = compileAccountRouting(
        nextConfig,
        githubAccountNamesOf(this.runtimes),
        m365TargetNamesOf(this.runtimes),
      )
      // The legacy table was never saved, so this change has no previous one.
      await this.commitTable(
        { routing: nextRouting, runtimes: this.runtimes },
        applyRuntime => this.dependencies.persistence.persistRouting({ next: nextConfig }, applyRuntime),
        { publish: 'in-journal', failureMessage: 'Could not enable named-account routing.' },
      )
      this.routingEnabled = true
    })
  }

  beginAddAccount(input: AddAccountInput): Promise<AccountAuthenticationSession> {
    const start = this.startAccountAuthentication(input)
    this.authenticationStarts.add(start)
    void start.then(
      () => { this.authenticationStarts.delete(start) },
      () => { this.authenticationStarts.delete(start) },
    )
    return start
  }

  getAuthenticationSession(id: string): AccountAuthenticationSession | undefined {
    const session = this.sessions.get(id)
    return session ? publicSession(session) : undefined
  }

  async waitForAuthentication(id: string): Promise<AccountAuthenticationSession> {
    const session = this.sessions.get(id)
    if (!session) {
      throw new AccountManagementError('Account authentication session was not found.', 404)
    }
    return session.settled
  }

  async setDefaultAccount(rawAccountName: string): Promise<void> {
    this.assertRunning()
    if (!this.routingEnabled) {
      throw new AccountManagementError(
        'Enable named-account routing before changing the default account.',
        409,
      )
    }
    const accountName = parseAccountName(rawAccountName)
    await this.runMutation(async () => {
      this.assertRunning()
      if (!this.runtimes.has(accountName)) {
        throw new AccountManagementError(
          `Account ${JSON.stringify(accountName)} does not exist.`,
          404,
        )
      }
      if (accountName === this.routing.defaultAccount) {
        return
      }

      const nextConfig = routingConfig({
        ...this.routing,
        defaultAccount: accountName,
      })
      const nextRouting = compileAccountRouting(
        nextConfig,
        githubAccountNamesOf(this.runtimes),
        m365TargetNamesOf(this.runtimes),
      )
      const update = { previous: routingConfig(this.routing), next: nextConfig }
      await this.commitTable(
        { routing: nextRouting, runtimes: this.runtimes },
        applyRuntime => this.dependencies.persistence.persistRouting(update, applyRuntime),
        { publish: 'in-journal', failureMessage: 'Could not switch the default account.' },
      )
    })
  }

  /** Removes a routed account without changing ownership of in-flight requests. */
  async removeAccount(rawAccountName: string): Promise<void> {
    this.assertRunning()
    const accountName = parseAccountName(rawAccountName)
    if (accountName === RESERVED_M365_TARGET || this.runtimes.get(accountName)?.auth.upstream === 'm365') {
      await this.removeM365Target(accountName)
      return
    }
    await this.runMutation(async () => {
      this.assertRunning()
      if (this.reservedAccountNames.has(accountName)) {
        throw new AccountManagementError(
          `Account ${JSON.stringify(accountName)} is being authenticated.`,
          409,
        )
      }
      if (!this.runtimes.has(accountName)) {
        throw new AccountManagementError(
          `Account ${JSON.stringify(accountName)} does not exist.`,
          404,
        )
      }
      if (this.runtimes.size === 1 || accountName === this.routing.defaultAccount) {
        throw new AccountManagementError(
          'Choose another default target before removing this account.',
          409,
        )
      }

      const current = routingConfig(this.routing)
      const nextConfig: AccountRoutingConfig = {
        ...current,
        hostnames: Object.fromEntries(
          Object.entries(current.hostnames).filter(([, target]) => target !== accountName),
        ),
      }
      const nextRuntimes = new Map(this.runtimes)
      nextRuntimes.delete(accountName)
      const nextRouting = compileAccountRouting(
        nextConfig,
        githubAccountNamesOf(nextRuntimes),
        m365TargetNamesOf(nextRuntimes),
      )
      await this.commitTable(
        { routing: nextRouting, runtimes: nextRuntimes },
        applyRuntime => this.dependencies.persistence.removeAccount(
          accountName,
          { previous: current, next: nextConfig },
          applyRuntime,
        ),
        { publish: 'in-journal', failureMessage: 'Could not remove the account.' },
      )

      this.knownAccountNames.delete(accountName)
      const cleanup = this.refreshCleanups.get(accountName)
      this.refreshCleanups.delete(accountName)
      cleanup?.()
    })
  }

  /**
   * Registers the M365 target as a route target, persisting routing and broker
   * identity together so failures leave the previous state untouched.
   */
  async registerM365Target(
    input: M365TargetInput = {},
  ): Promise<void> {
    this.assertRunning()
    const parsedInput = parseM365TargetInput(input)
    await this.runMutation(async () => {
      const targetName = parsedInput.target ?? RESERVED_M365_TARGET
      if (this.runtimes.has(targetName) || this.knownAccountNames.has(targetName) || this.reservedAccountNames.has(targetName)) {
        throw new AccountManagementError(
          targetName === RESERVED_M365_TARGET
            ? 'The M365 target is already registered.'
            : `Target ${JSON.stringify(targetName)} is already registered.`,
          409,
        )
      }
      const persist = this.requireM365Persistence()
      const current = routingConfig(this.routing)
      const hostname = parsedInput.hostname ?? (
        targetName === RESERVED_M365_TARGET
          ? M365_DEFAULT_HOSTNAME
          : `${targetName}.${current.baseHostname}`
      )
      this.assertHostnameAvailable(hostname, targetName)
      // Precedence: explicit Dashboard account > --msc-auth-account > saved account unless cleared (`null`).
      const account = parsedInput.account || this.authDefaults.mscAuthAccount
        || (parsedInput.account === undefined
          ? (targetName === RESERVED_M365_TARGET
              ? getCachedConfig().m365?.account
              : getCachedConfig().m365Targets?.[targetName]?.account)
          : undefined)
      const nextConfig: AccountRoutingConfig = {
        ...current,
        hostnames: { ...current.hostnames, [hostname]: targetName },
      }
      const runtime = createTargetRuntime(targetName, 'm365', {
        m365Endpoint: parsedInput.endpoint,
        mscAuthAccount: account,
        auth: this.authDefaults,
      })
      const nextRuntimes = new Map(this.runtimes)
      nextRuntimes.set(targetName, runtime)
      const nextRouting = compileAccountRouting(
        nextConfig,
        githubAccountNamesOf(nextRuntimes),
        m365TargetNamesOf(nextRuntimes),
      )

      await this.commitTable(
        { routing: nextRouting, runtimes: nextRuntimes },
        applyRuntime => persist({
          target: targetName,
          routing: { previous: current, next: nextConfig },
          account: parsedInput.account,
          endpoint: parsedInput.endpoint,
        }, applyRuntime),
        {
          publish: 'after-commit',
          failureMessage: 'Could not register the M365 target.',
          warmUp: () => initializeM365Target(runtime),
        },
      )
    })
  }

  /** Removes the M365 target; in-flight requests finish on the old runtime. */
  async removeM365Target(rawTargetName = RESERVED_M365_TARGET): Promise<void> {
    this.assertRunning()
    const targetName = parseAccountName(rawTargetName)
    await this.runMutation(async () => {
      this.assertRunning()
      const existing = this.runtimes.get(targetName)
      if (!existing || existing.auth.upstream !== 'm365') {
        throw new AccountManagementError('The M365 target is not registered.', 404)
      }
      if (this.runtimes.size === 1) {
        throw new AccountManagementError(
          'The M365 target is the only target and cannot be removed.',
          409,
        )
      }
      if (this.routing.defaultAccount === targetName) {
        throw new AccountManagementError(
          'Choose another default target before removing the M365 target.',
          409,
        )
      }
      const persist = this.requireM365Persistence()

      const current = routingConfig(this.routing)
      const hostnames = Object.fromEntries(
        Object.entries(current.hostnames).filter(([, target]) => target !== targetName),
      )
      const nextConfig: AccountRoutingConfig = { ...current, hostnames }
      const nextRuntimes = new Map(this.runtimes)
      nextRuntimes.delete(targetName)
      const nextRouting = compileAccountRouting(
        nextConfig,
        githubAccountNamesOf(nextRuntimes),
        m365TargetNamesOf(nextRuntimes),
      )

      await this.commitTable(
        { routing: nextRouting, runtimes: nextRuntimes },
        applyRuntime => persist({
          target: targetName,
          removeTarget: targetName !== RESERVED_M365_TARGET,
          routing: { previous: current, next: nextConfig },
        }, applyRuntime),
        { publish: 'after-commit', failureMessage: 'Could not remove the M365 target.' },
      )
    })
  }

  async configureM365Target(
    input: M365TargetInput,
  ): Promise<void> {
    this.assertRunning()
    const parsedInput = parseM365TargetInput(input)
    await this.runMutation(async () => {
      const targetName = parsedInput.target ?? RESERVED_M365_TARGET
      const currentRuntime = this.runtimes.get(targetName)
      const persist = this.requireM365Persistence()
      if (!currentRuntime) {
        if (parsedInput.account !== undefined || parsedInput.hostname !== undefined
          || parsedInput.endpoint === undefined || targetName !== RESERVED_M365_TARGET) {
          throw new AccountManagementError('The M365 target is not registered.', 404)
        }
        await persistOrFail('Could not update the M365 target.', () => persist({
          target: targetName,
          endpoint: parsedInput.endpoint,
        }, () => {}))
        return
      }
      if (currentRuntime.auth.upstream !== 'm365') {
        throw new AccountManagementError(`Target ${JSON.stringify(targetName)} is not an M365 target.`, 400)
      }

      const current = routingConfig(this.routing)
      const account = parsedInput.account === undefined
        ? currentRuntime.auth.mscAuthAccount
        : parsedInput.account || this.authDefaults.mscAuthAccount
      const endpoint = parsedInput.endpoint ?? currentRuntime.auth.m365Endpoint
      const hostname = parsedInput.hostname === undefined
        ? dedicatedHostnamesByAccount(this.routing).get(targetName)!
        : parsedInput.hostname
      this.assertHostnameAvailable(hostname, targetName)
      const hostnames = Object.fromEntries(
        Object.entries(current.hostnames).filter(([, target]) => target !== targetName),
      )
      const nextConfig: AccountRoutingConfig = {
        ...current,
        hostnames: { ...hostnames, [hostname]: targetName },
      }
      const accountChanged = (parsedInput.account !== undefined)
        && account !== currentRuntime.auth.mscAuthAccount
      const runtimeChanged = accountChanged || endpoint !== currentRuntime.auth.m365Endpoint
      const runtime = runtimeChanged
        ? createTargetRuntime(targetName, 'm365', {
            m365Endpoint: endpoint,
            mscAuthAccount: account,
            auth: this.authDefaults,
          })
        : currentRuntime
      const nextRuntimes = new Map(this.runtimes)
      nextRuntimes.set(targetName, runtime)
      const nextRouting = compileAccountRouting(
        nextConfig,
        githubAccountNamesOf(nextRuntimes),
        m365TargetNamesOf(nextRuntimes),
      )

      await this.commitTable(
        { routing: nextRouting, runtimes: nextRuntimes },
        applyRuntime => persist({
          target: targetName,
          routing: { previous: current, next: nextConfig },
          account: parsedInput.account,
          endpoint: parsedInput.endpoint,
        }, applyRuntime),
        {
          publish: 'after-commit',
          failureMessage: 'Could not update the M365 target.',
          warmUp: async () => {
            if (accountChanged)
              resetMscTokenCache()
            if (runtimeChanged) {
              await initializeM365Target(runtime)
            }
          },
        },
      )
    })
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return
    }
    this.stopped = true
    for (const controller of this.authenticationControllers) {
      controller.abort(new DOMException('Server stopped', 'AbortError'))
    }
    await Promise.allSettled(this.authenticationStarts)
    await Promise.allSettled(
      Array.from(this.sessions.values(), session => session.settled),
    )
    await this.mutationTail
    for (const cleanup of this.refreshCleanups.values()) {
      cleanup()
    }
    this.refreshCleanups.clear()
  }

  private assertHostnameAvailable(hostname: string, owner: string): void {
    const currentOwner = this.routing.hostnames.get(hostname)
    if (currentOwner !== undefined && currentOwner !== owner) {
      throw new AccountManagementError(
        `Hostname ${JSON.stringify(hostname)} already reaches account ${JSON.stringify(currentOwner)}.`,
        409,
      )
    }
    if (currentOwner === undefined && this.reservedHostnames.has(hostname)) {
      throw new AccountManagementError(
        `Hostname ${JSON.stringify(hostname)} is reserved by an account authentication in progress.`,
        409,
      )
    }
  }

  private requireM365Persistence(): NonNullable<AccountManagerPersistence['persistM365Target']> {
    const persist = this.dependencies.persistence.persistM365Target
    if (!persist) {
      throw new AccountManagementError('This process cannot persist target changes.', 409)
    }
    return persist
  }

  private async startAccountAuthentication(
    input: AddAccountInput,
  ): Promise<AccountAuthenticationSession> {
    this.assertRunning()
    if (!this.routingEnabled) {
      throw new AccountManagementError(
        'Enable named-account routing before adding another account.',
        409,
      )
    }
    const accountName = parseAccountName(input.accountName)
    const hostname = parseHostname(input.hostname)
    const gheDomain = parseGheDomain(input.gheDomain)
    if (accountName === RESERVED_M365_TARGET) {
      throw new AccountManagementError(
        `The account name ${JSON.stringify(RESERVED_M365_TARGET)} is reserved for the Microsoft 365 gateway.`,
        409,
      )
    }
    if (hostname === this.routing.baseHostname) {
      throw new AccountManagementError(
        'A dedicated account hostname must differ from the base hostname.',
        400,
      )
    }
    if (this.knownAccountNames.has(accountName) || this.reservedAccountNames.has(accountName) || this.runtimes.has(accountName)) {
      throw new AccountManagementError(
        `Account ${JSON.stringify(accountName)} already exists or is being authenticated.`,
        409,
      )
    }
    if (this.routing.hostnames.has(hostname) || this.reservedHostnames.has(hostname)) {
      throw new AccountManagementError(
        `Hostname ${JSON.stringify(hostname)} is already configured or reserved.`,
        409,
      )
    }
    this.makeRoomForAuthenticationSession()

    this.reservedAccountNames.add(accountName)
    this.reservedHostnames.add(hostname)
    const abortController = new AbortController()
    this.authenticationControllers.add(abortController)
    let flow: Awaited<ReturnType<typeof beginAccountDeviceAuthentication>>
    try {
      flow = await this.dependencies.beginAuthentication({
        accountName,
        authDefaults: this.authDefaults,
        gheDomain,
        signal: abortController.signal,
      })
    }
    catch (error) {
      this.authenticationControllers.delete(abortController)
      this.releaseReservation(accountName, hostname)
      this.assertRunning()
      throw new AccountManagementError(
        'Could not start account authentication.',
        502,
        { cause: error },
      )
    }
    if (this.stopped) {
      abortController.abort(new DOMException('Server stopped', 'AbortError'))
      await flow.completion.then(
        authenticated => authenticated.stopRefresh(),
        () => {},
      ).catch(() => {})
      this.authenticationControllers.delete(abortController)
      this.releaseReservation(accountName, hostname)
      throw shuttingDownError()
    }

    const session: InternalAuthenticationSession = {
      id: this.dependencies.createSessionId(),
      state: 'pending',
      accountName,
      hostname,
      authorization: flow.authorization,
      abortController,
      settled: Promise.resolve(undefined as never),
    }
    session.settled = this.completeAuthenticationSession(
      session,
      flow.completion,
      gheDomain,
    )
    this.sessions.set(session.id, session)
    return publicSession(session)
  }

  private async completeAuthenticationSession(
    session: InternalAuthenticationSession,
    completion: Promise<AuthenticatedAccount>,
    gheDomain: string | undefined,
  ): Promise<AccountAuthenticationSession> {
    try {
      const authenticated = await completion
      if (this.stopped) {
        authenticated.stopRefresh()
        throw shuttingDownError()
      }
      await this.runMutation(async () => {
        if (this.stopped) {
          authenticated.stopRefresh()
          throw shuttingDownError()
        }
        const nextRuntimes = new Map(this.runtimes)
        nextRuntimes.set(session.accountName, authenticated.runtime)
        const previousConfig = routingConfig(this.routing)
        const nextConfig = routingConfig(this.routing)
        nextConfig.hostnames[session.hostname] = session.accountName
        const nextRouting = compileAccountRouting(
          nextConfig,
          githubAccountNamesOf(nextRuntimes),
          m365TargetNamesOf(nextRuntimes),
        )
        try {
          await this.commitTable(
            { routing: nextRouting, runtimes: nextRuntimes },
            applyRuntime => this.dependencies.persistence.addAccount({
              accountName: session.accountName,
              hostname: session.hostname,
              gheDomain,
              githubToken: authenticated.githubToken,
              routing: { previous: previousConfig, next: nextConfig },
            }, applyRuntime),
            { publish: 'in-journal' },
          )
        }
        catch (error) {
          authenticated.stopRefresh()
          throw error
        }
        this.knownAccountNames.add(session.accountName)
        this.refreshCleanups.set(session.accountName, authenticated.stopRefresh)
      })
      session.state = 'succeeded'
    }
    catch (error) {
      session.state = 'failed'
      // Expose 409 cross-process routing conflicts; keep other auth failures generic.
      session.message = error instanceof AccountManagementError && error.status === 409
        ? error.message
        : 'Account authentication failed.'
    }
    finally {
      this.authenticationControllers.delete(session.abortController)
      this.releaseReservation(session.accountName, session.hostname)
    }
    return publicSession(session)
  }

  private releaseReservation(accountName: string, hostname: string): void {
    this.reservedAccountNames.delete(accountName)
    this.reservedHostnames.delete(hostname)
  }

  private makeRoomForAuthenticationSession(): void {
    let sessionCount = this.reservedAccountNames.size
    for (const session of this.sessions.values()) {
      if (session.state !== 'pending') {
        sessionCount++
      }
    }
    if (sessionCount < MAX_AUTHENTICATION_SESSIONS) {
      return
    }
    for (const [id, session] of this.sessions) {
      if (session.state === 'pending') {
        continue
      }
      this.sessions.delete(id)
      sessionCount--
      if (sessionCount < MAX_AUTHENTICATION_SESSIONS) {
        return
      }
    }
    throw new AccountManagementError(
      'Too many account authentication sessions are in progress.',
      429,
    )
  }

  /**
   * Single commit path for routing-table mutations: persists, publishes to
   * process-wide routing state, and then adopts the table locally.
   * `in-journal` publishes inside the persistence journal and republishes the
   * previous table on failure; `after-commit` awaits warm-up before publishing.
   */
  private async commitTable(
    next: { routing: CompiledAccountRouting, runtimes: Map<string, AccountRuntime> },
    persist: (applyRuntime: () => void) => Promise<void>,
    options: TableCommitOptions,
  ): Promise<void> {
    const publishNext = () => configureAccountRuntimes(next.routing, next.runtimes.values())
    if (options.publish === 'in-journal') {
      let runtimeApplied = false
      await persistOrFail(options.failureMessage, async () => {
        try {
          await persist(() => {
            publishNext()
            runtimeApplied = true
          })
        }
        catch (error) {
          if (runtimeApplied) {
            this.republishCommittedTable()
          }
          throw error
        }
      })
    }
    else {
      await persistOrFail(options.failureMessage, () => persist(() => {}))
      await options.warmUp?.()
      publishNext()
    }
    this.routing = next.routing
    this.runtimes = next.runtimes
  }

  private republishCommittedTable(): void {
    // Until legacy bootstrap commits, the process serves the legacy runtime without routing.
    if (this.routingEnabled) {
      configureAccountRuntimes(this.routing, this.runtimes.values())
    }
    else {
      disableAccountRouting()
    }
  }

  private assertRunning(): void {
    if (this.stopped) {
      throw shuttingDownError()
    }
  }

  private runMutation<T>(mutation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(mutation, mutation)
    this.mutationTail = result.then(() => {}, () => {})
    return result
  }

  private assertManagedRoutingInvariant(): void {
    const hostnames = dedicatedHostnamesByAccount(this.routing)
    for (const accountName of this.runtimes.keys()) {
      if (!hostnames.has(accountName)) {
        throw new Error(
          `Dashboard account management requires exactly one dedicated hostname for account ${JSON.stringify(accountName)}.`,
        )
      }
    }
  }
}
