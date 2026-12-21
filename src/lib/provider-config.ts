import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { z } from 'zod'

import { m365EndpointSchema } from '~/lib/m365-endpoints'
import { PATHS } from '~/lib/paths'

const nonempty = z.string().trim().min(1)
const headerValue = nonempty.regex(/^[\x20-\x7E]+$/)

const modelSchema = z.strictObject({
  id: nonempty,
  upstreamModel: headerValue,
  displayName: nonempty.optional(),
  thinkingMode: z.enum(['adaptive', 'budget']).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  contextWindow: z.number().int().positive().optional(),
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

export function resolveProviderConfigPath(cliPath?: string): string {
  return resolve(
    cliPath?.trim()
    || process.env.GHC_PROVIDER_CONFIG?.trim()
    || PATHS.PROVIDER_CONFIG_PATH
    || resolve(PATHS.APP_DIR, 'provider-config.json'),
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

/** Test hook: install an isolated config or restore lazy loading. */
export function setProviderConfigForTests(config?: ProviderConfig): void {
  cached = config && { path: resolveProviderConfigPath(), config: providerConfigSchema.parse(config) }
}

export function getM365ProviderEndpoints(): readonly M365ProviderEndpointConfig[] {
  return (cached ??= loadProviderConfig()).config?.m365?.endpoints ?? []
}

export function resolveM365ProviderEndpoint(selected?: string): M365ProviderEndpointConfig {
  const state = cached ??= loadProviderConfig()
  const m365 = state.config?.m365
  if (!m365?.endpoints.length)
    throw new Error(state.error ?? `M365 provider is not configured; create ${state.path} with m365.endpoints.`)
  const endpoint = selected ?? m365.defaultEndpoint
  const config = endpoint ? m365.endpoints.find(entry => entry.endpoint === endpoint) : m365.endpoints[0]
  if (!config)
    throw new Error(`Selected M365 endpoint is not configured in ${state.path}; choose an endpoint listed in m365.endpoints.`)
  return config
}
