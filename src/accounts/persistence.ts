import type { AccountManagementTransactionPaths } from '~/lib/account-management-transaction'
import type {
  AccountRoutingUpdate,
} from '~/lib/account-routing'
import type { CredentialPaths } from '~/lib/credentials'

import { z } from 'zod'
import { normalizeGheDomain } from '~/clients/ghe-domain'
import {
  beginAccountManagementTransaction,
  commitAccountManagementTransaction,
  rollbackAccountManagementTransaction,
} from '~/lib/account-management-transaction'
import {
  accountRoutingSchema,
  compileAccountRouting,
  normalizeAccountName,
  normalizeDnsHostname,
  rebaseAccountRoutingUpdate,
} from '~/lib/account-routing'
import { getCachedConfig, updateConfigField, writeConfigField } from '~/lib/config'
import { readGitHubCredentials, removeGitHubCredential, writeNewGitHubCredential } from '~/lib/credentials'
import { m365EndpointSchema } from '~/lib/m365-endpoints'
import { PATHS } from '~/lib/paths'
import { resolveM365ProviderEndpoint } from '~/lib/provider-config'

export interface AddAccountInput {
  accountName: string
  gheDomain?: string
  hostname: string
}

export class AccountManagementError extends Error {
  readonly status: number

  constructor(message: string, status: number, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AccountManagementError'
    this.status = status
  }
}

interface PersistAccountInput extends AddAccountInput {
  githubToken: string
  routing: AccountRoutingUpdate
}

export interface M365TargetInput {
  target?: string
  account?: string | null
  hostname?: string
  endpoint?: string
}

export interface PersistM365TargetInput {
  target?: string
  removeTarget?: boolean
  routing?: AccountRoutingUpdate
  account?: string | null
  endpoint?: string
}

export interface AccountManagerPersistence {
  addAccount: (
    input: PersistAccountInput,
    applyRuntime: () => void,
  ) => Promise<void>
  removeAccount: (
    accountName: string,
    routing: AccountRoutingUpdate,
    applyRuntime: () => void,
  ) => Promise<void>
  persistRouting: (
    routing: AccountRoutingUpdate,
    applyRuntime: () => void,
  ) => Promise<void>
  /** Writes routing and M365 settings in one journal, preserving omitted settings. */
  persistM365Target?: (
    input: PersistM365TargetInput,
    applyRuntime: () => void,
  ) => Promise<void>
}

export interface AccountManagerPaths
  extends AccountManagementTransactionPaths, CredentialPaths {}

const m365TargetInputSchema = z.object({
  target: z.string().min(1).optional(),
  account: z.string().nullable().optional(),
  hostname: z.string().optional(),
  endpoint: m365EndpointSchema.optional(),
}).strict()

export function createAccountManagerPersistence(
  paths: AccountManagerPaths = PATHS,
): AccountManagerPersistence {
  return {
    addAccount: async (input, applyRuntime) => {
      await runPersistedAccountMutation(paths, async () => {
        await writeNewGitHubCredential(
          input.githubToken,
          input.gheDomain,
          paths,
          input.accountName,
        )
        await writeAccountRouting(paths, input.routing)
        applyRuntime()
      })
    },
    removeAccount: async (accountName, routing, applyRuntime) => {
      await runPersistedAccountMutation(paths, async () => {
        await removeGitHubCredential(accountName, paths)
        await writeAccountRouting(paths, routing)
        applyRuntime()
      })
    },
    persistRouting: async (routing, applyRuntime) => {
      await runPersistedAccountMutation(paths, async () => {
        await writeAccountRouting(paths, routing)
        applyRuntime()
      })
    },
    persistM365Target: async (input, applyRuntime) => {
      await runPersistedAccountMutation(paths, async () => {
        const targetName = input.target ?? 'm365'
        const m365Names = new Set(Object.keys(getCachedConfig().m365Targets ?? {}))
        if (targetName !== 'm365') {
          if (input.removeTarget)
            m365Names.delete(targetName)
          else
            m365Names.add(targetName)
        }
        if (targetName === 'm365') {
          if (input.account !== undefined || input.endpoint !== undefined) {
            await writeConfigField('m365', {
              ...(input.account !== undefined ? { account: input.account ?? undefined } : {}),
              ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
            }, {
              configPath: paths.CONFIG_PATH,
              failOnReadError: true,
            })
          }
        }
        else {
          await updateConfigField('m365Targets', (stored) => {
            const current = (stored && typeof stored === 'object' && !Array.isArray(stored))
              ? { ...(stored as Record<string, { account?: string, upn?: string, endpoint?: string }>) }
              : {}
            if (input.removeTarget) {
              delete current[targetName]
            }
            else {
              const prev = current[targetName] ?? {}
              const nextEntry: { account?: string, upn?: string, endpoint?: string } = { ...prev }
              if (input.account !== undefined) {
                if (input.account === null)
                  delete nextEntry.account
                else
                  nextEntry.account = input.account
              }
              if (input.endpoint !== undefined)
                nextEntry.endpoint = input.endpoint
              current[targetName] = nextEntry
            }
            return Object.keys(current).length > 0 ? current : undefined
          }, {
            configPath: paths.CONFIG_PATH,
            failOnReadError: true,
          })
        }
        if (input.routing !== undefined) {
          await writeAccountRouting(paths, input.routing, m365Names)
        }
        applyRuntime()
      })
    },
  }
}

/**
 * Rebase a routing change onto the current config.json inside the caller's
 * journal, rejecting conflicts against credentials stored by another process.
 */
async function writeAccountRouting(
  paths: AccountManagerPaths,
  update: AccountRoutingUpdate,
  extraM365TargetNames?: Iterable<string>,
): Promise<void> {
  const credentials = await readGitHubCredentials(paths)
  const accountNames = Object.keys(credentials?.accounts ?? {})
  const m365Names = extraM365TargetNames ?? Object.keys(getCachedConfig().m365Targets ?? {})
  await updateConfigField('accountRouting', (stored) => {
    try {
      const routing = rebaseAccountRoutingUpdate(
        stored === undefined ? undefined : accountRoutingSchema.parse(stored),
        update,
      )
      compileAccountRouting(routing, accountNames, m365Names)
      return routing
    }
    catch (error) {
      throw new AccountManagementError(
        'config.json accountRouting was changed by another ghc-proxy process in a way that conflicts with this change. Restart ghc-proxy to load the saved routing, then try again.',
        409,
        { cause: error },
      )
    }
  }, {
    configPath: paths.CONFIG_PATH,
    failOnReadError: true,
  })
}

async function runPersistedAccountMutation(
  paths: AccountManagerPaths,
  mutation: () => Promise<void>,
): Promise<void> {
  const previousConfig = { ...getCachedConfig() }
  await beginAccountManagementTransaction(paths)
  try {
    await mutation()
    await commitAccountManagementTransaction(paths)
  }
  catch (error) {
    try {
      await rollbackAccountManagementTransaction(paths)
      const config = getCachedConfig()
      for (const key of Object.keys(config)) {
        Reflect.deleteProperty(config, key)
      }
      Object.assign(config, previousConfig)
    }
    catch (rollbackError) {
      throw new Error(
        'Account management update failed and could not be rolled back. Restart ghc-proxy to recover the transaction journal before retrying.',
        { cause: rollbackError },
      )
    }
    throw error
  }
}

/**
 * Runs a persistence step. With a failure message, an unexpected failure
 * surfaces as a 500 management error; without one it propagates unchanged.
 */
export async function persistOrFail(
  failureMessage: string | undefined,
  persist: () => Promise<void>,
): Promise<void> {
  try {
    await persist()
  }
  catch (error) {
    if (failureMessage === undefined || error instanceof AccountManagementError) {
      throw error
    }
    throw new AccountManagementError(failureMessage, 500, { cause: error })
  }
}

export function parseM365TargetInput(input: M365TargetInput): M365TargetInput {
  const result = m365TargetInputSchema.safeParse(input)
  if (!result.success) {
    throw new AccountManagementError('Invalid M365 target settings.', 400, { cause: result.error })
  }
  if (result.data.endpoint !== undefined) {
    try {
      resolveM365ProviderEndpoint(result.data.endpoint)
    }
    catch (error) {
      throw new AccountManagementError((error as Error).message, 400, { cause: error })
    }
  }
  return {
    ...result.data,
    ...(result.data.target !== undefined ? { target: parseAccountName(result.data.target) } : {}),
    ...(result.data.hostname !== undefined ? { hostname: parseHostname(result.data.hostname) } : {}),
  }
}

export function parseAccountName(value: string): string {
  try {
    return normalizeAccountName(value)
  }
  catch (error) {
    throw new AccountManagementError('Invalid account name.', 400, { cause: error })
  }
}

export function parseHostname(value: string): string {
  try {
    return normalizeDnsHostname(value)
  }
  catch (error) {
    throw new AccountManagementError('Invalid account hostname.', 400, { cause: error })
  }
}

export function parseGheDomain(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined
  }
  try {
    return normalizeGheDomain(value)
  }
  catch (error) {
    throw new AccountManagementError('Invalid GHE tenant.', 400, { cause: error })
  }
}
