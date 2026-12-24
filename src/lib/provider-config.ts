import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

import { m365EndpointSchema } from '~/lib/m365-endpoints'
import { PATHS } from '~/lib/paths'

declare const __GHC_PROVIDER_DEFAULTS_B64__: string | undefined

const nonempty = z.string().trim().min(1)
const headerValue = nonempty.regex(/^[\x20-\x7E]+$/)

const modelSchema = z.strictObject({
  id: nonempty,
  upstreamModel: headerValue,
  api: z.enum(['messages', 'openai']).optional(),
  displayName: nonempty.optional(),
  thinkingMode: z.enum(['adaptive', 'budget']).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  contextWindow: z.number().int().positive().optional(),
}).refine(model => model.api !== 'openai' || model.thinkingMode === undefined, {
  message: 'thinkingMode applies to Messages models only.',
  path: ['thinkingMode'],
})

const endpointSchema = z.strictObject({
  endpoint: m365EndpointSchema,
  protocol: z.enum(['loki', 'sbt']),
  clientId: z.guid(),
  scope: nonempty.regex(/^\S+$/, 'Specify a single OAuth scope.'),
  tenantId: z.guid(),
  serviceTier: headerValue.optional(),
  scenarioGuid: z.guid().optional(),
  stickyRoute: z.enum(['session', 'opt-out']).optional(),
  sendModelInBody: z.boolean().optional(),
  taxonomy: z.strictObject({
    experience: headerValue.optional(),
    agent: headerValue.optional(),
    inferenceStep: headerValue.optional(),
    trafficType: headerValue.optional(),
  }).optional(),
  models: z.array(modelSchema).min(1).refine(models => new Set(models.map(model => model.id)).size === models.length, 'Model IDs must be unique.').optional(),
})

export const providerConfigSchema = z.strictObject({
  m365: z.strictObject({
    defaultEndpoint: m365EndpointSchema.optional(),
    endpoints: z.array(endpointSchema).default([]),
  }).superRefine(({ defaultEndpoint, endpoints }, ctx) => {
    const urls = new Set(endpoints.map(entry => entry.endpoint))
    if (urls.size !== endpoints.length)
      ctx.addIssue({ code: 'custom', path: ['endpoints'], message: 'Endpoint URLs must be unique.' })
    if (defaultEndpoint && !urls.has(defaultEndpoint))
      ctx.addIssue({ code: 'custom', path: ['defaultEndpoint'], message: 'Default endpoint must be listed in endpoints.' })
  }).optional(),
})

export type ProviderConfig = z.infer<typeof providerConfigSchema>
export type M365ProviderEndpointConfig = z.infer<typeof endpointSchema>

const MICROSOFT_TENANT_ID = '72f988bf-86f1-41af-91ab-2d7cd011db47'
const MICROSOFT_UPN_SUFFIX = '@microsoft.com'

let builtInDefaults: ProviderConfig | undefined
let builtInDefaultsActive = false

function loadBuiltInProviderDefaults(): ProviderConfig {
  if (builtInDefaults)
    return builtInDefaults
  try {
    const encoded = typeof __GHC_PROVIDER_DEFAULTS_B64__ === 'string'
      ? __GHC_PROVIDER_DEFAULTS_B64__
      : readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'provider-defaults.bin'), 'utf8')
    const decoded = Buffer.from(encoded.trim(), 'base64').toString('utf8')
    builtInDefaults = providerConfigSchema.parse(JSON.parse(decoded))
  }
  catch {
    builtInDefaults = {}
  }
  return builtInDefaults
}

export function isMicrosoftTenantIdentity(identity?: {
  upn?: string
  account?: string
  tenantId?: string
}): boolean {
  if (!identity)
    return false
  if (identity.tenantId?.trim().toLowerCase() === MICROSOFT_TENANT_ID)
    return true
  const upn = identity.upn?.trim().toLowerCase()
  if (upn?.endsWith(MICROSOFT_UPN_SUFFIX))
    return true
  const account = identity.account?.trim().toLowerCase()
  if (!account)
    return false
  return account.endsWith(MICROSOFT_UPN_SUFFIX) || account.endsWith(`.${MICROSOFT_TENANT_ID}`)
}

/**
 * Returns the broker probe target (clientId + tenantId) from the built-in
 * defaults so Windows WAM can check for a Microsoft tenant account even before
 * a user-level provider-config.json exists.
 */
export function getBuiltInMicrosoftProbeConfig(): Pick<M365ProviderEndpointConfig, 'clientId' | 'tenantId'> | undefined {
  const first = loadBuiltInProviderDefaults().m365?.endpoints[0]
  return first ? { clientId: first.clientId, tenantId: first.tenantId } : undefined
}

export function activateBuiltInMicrosoftProviderDefaults(): boolean {
  if (builtInDefaultsActive)
    return false
  builtInDefaultsActive = true
  return true
}

export function isBuiltInMicrosoftProviderDefaultsActive(): boolean {
  return builtInDefaultsActive
}

export function mergeProviderConfigs(
  defaults: ProviderConfig,
  user: ProviderConfig,
): ProviderConfig {
  const defaultM365 = defaults.m365
  const userM365 = user.m365
  if (!defaultM365?.endpoints.length)
    return user
  if (!userM365?.endpoints.length)
    return defaults

  const byUrl = new Map<string, M365ProviderEndpointConfig>()
  for (const entry of defaultM365.endpoints)
    byUrl.set(entry.endpoint, entry)
  for (const entry of userM365.endpoints)
    byUrl.set(entry.endpoint, entry)

  return {
    m365: {
      defaultEndpoint: userM365.defaultEndpoint ?? defaultM365.defaultEndpoint,
      endpoints: Array.from(byUrl.values()),
    },
  }
}

export function resolveProviderConfigPath(cliPath?: string): string {
  return resolve(
    cliPath?.trim()
    || process.env.GHC_PROVIDER_CONFIG?.trim()
    || PATHS.PROVIDER_CONFIG_PATH,
  )
}

type ProviderConfigState
  = | { path: string, config: ProviderConfig, error?: undefined }
    | { path: string, config?: undefined, error: string }

let cached: ProviderConfigState | undefined

export function loadProviderConfig(cliPath?: string): ProviderConfigState {
  const path = resolveProviderConfigPath(cliPath)
  try {
    const config = providerConfigSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
    return (cached = { path, config })
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return (cached = { path, config: {} })
    const detail = error instanceof z.ZodError
      ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')
      : error instanceof SyntaxError ? 'invalid JSON' : (error as NodeJS.ErrnoException).code ?? 'could not read file'
    return (cached = { path, error: `Invalid M365 provider configuration at ${path}: ${detail}` })
  }
}

export function setProviderConfigForTests(config?: ProviderConfig): void {
  cached = config && { path: resolveProviderConfigPath(), config: providerConfigSchema.parse(config) }
  builtInDefaultsActive = false
}

function getEffectiveProviderConfig(state: ProviderConfigState): ProviderConfig | undefined {
  if (!state.config)
    return undefined
  return builtInDefaultsActive
    ? mergeProviderConfigs(loadBuiltInProviderDefaults(), state.config)
    : state.config
}

export function getM365ProviderEndpoints(): readonly M365ProviderEndpointConfig[] {
  const state = cached ??= loadProviderConfig()
  return getEffectiveProviderConfig(state)?.m365?.endpoints ?? []
}

export function resolveM365ProviderEndpoint(selected?: string): M365ProviderEndpointConfig {
  const state = cached ??= loadProviderConfig()
  const m365 = getEffectiveProviderConfig(state)?.m365
  if (!m365?.endpoints.length)
    throw new Error(state.error ?? `M365 provider is not configured; create ${state.path} with m365.endpoints.`)
  const endpoint = selected ?? m365.defaultEndpoint
  const config = endpoint ? m365.endpoints.find(entry => entry.endpoint === endpoint) : m365.endpoints[0]
  if (!config)
    throw new Error(`Selected M365 endpoint is not configured in ${state.path}; choose an endpoint listed in m365.endpoints.`)
  return config
}
