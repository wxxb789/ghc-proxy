import fs from 'node:fs/promises'
import consola from 'consola'
import { z } from 'zod'

import { accountRoutingSchema } from '~/lib/account-routing'
import { writePrivateFileAtomically } from '~/lib/atomic-file'
import { m365EndpointSchema } from '~/lib/m365-endpoints'
import { PATHS } from '~/lib/paths'

const reasoningEffortSchema = z.enum([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>

export const DEFAULT_UPSTREAM_QUEUE_MAX_RETRIES = 1
export const MAX_UPSTREAM_QUEUE_RETRIES = 2
export const DEFAULT_UPSTREAM_RECOVERY_BUDGET_SECONDS = 60
export const MIN_UPSTREAM_RECOVERY_BUDGET_SECONDS = 1
export const MAX_UPSTREAM_RECOVERY_BUDGET_SECONDS = 120

const configFileSchema = z.object({
  modelFallback: z.object({
    claudeOpus: z.string().optional(),
    claudeSonnet: z.string().optional(),
    claudeHaiku: z.string().optional(),
  }).optional(),
  smallModel: z.string().optional(),
  compactUseSmallModel: z.boolean().optional(),
  useFunctionApplyPatch: z.boolean().optional(),
  responsesApiAutoCompactInput: z.boolean().optional(),
  responsesApiAutoContextManagement: z.boolean().optional(),
  responsesApiContextManagementModels: z.array(z.string()).optional(),
  responsesApiParameterFilters: z.array(z.object({
    models: z.array(z.string()).min(1),
    params: z.array(z.string()).min(1),
  })).optional(),
  responsesApiParameterFiltersReplaceDefault: z.boolean().optional(),
  chatCompletionsUseMaxCompletionTokens: z.array(z.string()).optional(),
  responsesOfficialEmulator: z.boolean().optional(),
  responsesChatCompletionsFallback: z.boolean().optional(),
  acceptToolReference: z.boolean().optional(),
  responsesOfficialEmulatorTtlSeconds: z.number().int().positive().optional(),
  modelReasoningEfforts: z.record(z.string(), reasoningEffortSchema).optional(),
  modelRewrites: z.array(z.object({ from: z.string(), to: z.string() })).optional(),
  upstreamQueueConcurrency: z.number().int().positive().optional(),
  upstreamQueueMaxRetries: z.number().int().min(0).max(MAX_UPSTREAM_QUEUE_RETRIES).optional(),
  upstreamRecoveryBudgetSeconds: z.number()
    .int()
    .min(MIN_UPSTREAM_RECOVERY_BUDGET_SECONDS)
    .max(MAX_UPSTREAM_RECOVERY_BUDGET_SECONDS)
    .optional(),
  overloadFallbacks: z.record(z.string(), z.string()).optional(),
  upstreamQueueBaseDelaySeconds: z.number().int().nonnegative().optional(),
  upstreamQueueMaxDelaySeconds: z.number().int().positive().optional(),
  gheDomain: z.string().optional(),
  m365: z.object({
    account: z.string().optional(),
    upn: z.string().optional(),
    endpoint: m365EndpointSchema.optional(),
  }).optional(),
  m365Targets: z.record(z.string(), z.object({
    account: z.string().optional(),
    upn: z.string().optional(),
    endpoint: m365EndpointSchema.optional(),
  }).strict()).optional(),
  accountRouting: accountRoutingSchema.optional(),
}).passthrough()

export type ConfigFile = z.infer<typeof configFileSchema>

const KNOWN_CONFIG_KEYS = new Set(Object.keys(configFileSchema.shape))

let cachedConfig: ConfigFile = {}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigValidationError'
  }
}

export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'high'
export const DEFAULT_USE_FUNCTION_APPLY_PATCH = true
export const DEFAULT_COMPACT_USE_SMALL_MODEL = false
export const DEFAULT_RESPONSES_API_AUTO_COMPACT_INPUT = false
export const DEFAULT_RESPONSES_API_AUTO_CONTEXT_MANAGEMENT = false
export const DEFAULT_RESPONSES_API_PARAMETER_FILTERS_REPLACE_DEFAULT = false
export const DEFAULT_RESPONSES_OFFICIAL_EMULATOR = false
export const DEFAULT_RESPONSES_OFFICIAL_EMULATOR_TTL_SECONDS = 14_400

export async function readConfig(): Promise<ConfigFile> {
  let content: string | undefined
  try {
    content = await fs.readFile(PATHS.CONFIG_PATH, 'utf8')

    if (!content.trim()) {
      cachedConfig = {}
      return {}
    }

    const raw = JSON.parse(content) as unknown

    if (
      typeof raw !== 'object'
      || raw === null
      || Array.isArray(raw)
    ) {
      consola.warn('config.json is not a valid object. Using defaults.')
      cachedConfig = {}
      return {}
    }

    const rawConfig = withoutLegacyGitHubToken(raw as Record<string, unknown>)
    if ('accountRouting' in rawConfig) {
      const accountRoutingResult = accountRoutingSchema.safeParse(rawConfig.accountRouting)
      if (!accountRoutingResult.success) {
        cachedConfig = {}
        throw new ConfigValidationError(
          `config.json accountRouting is invalid: ${accountRoutingResult.error.issues.map(issue => issue.message).join('; ')}`,
        )
      }
    }
    if ('m365' in rawConfig) {
      const m365Result = configFileSchema.shape.m365.safeParse(rawConfig.m365)
      if (!m365Result.success) {
        cachedConfig = {}
        throw new ConfigValidationError(
          `config.json m365 is invalid: ${m365Result.error.issues.map(issue => issue.message).join('; ')}`,
        )
      }
    }
    const result = configFileSchema.safeParse(rawConfig)
    if (!result.success) {
      consola.warn(
        'config.json has invalid fields:',
        result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '),
        'Using defaults for invalid fields.',
      )
      // Pick only individually valid fields to avoid unsafe casts
      const partial: Record<string, unknown> = {}
      const rawObj = rawConfig
      for (const [key, schema] of Object.entries(configFileSchema.shape)) {
        if (key in rawObj) {
          const fieldResult = (schema as z.ZodTypeAny).safeParse(rawObj[key])
          if (fieldResult.success) {
            partial[key] = fieldResult.data
          }
        }
      }
      cachedConfig = sanitizeConfig(partial as ConfigFile)
      return cachedConfig
    }

    // Warn about unknown fields
    const unknownKeys = Object.keys(rawConfig)
      .filter(key => !KNOWN_CONFIG_KEYS.has(key))
    if (unknownKeys.length > 0) {
      consola.warn(`config.json contains unknown fields: ${unknownKeys.join(', ')}`)
    }

    cachedConfig = sanitizeConfig(result.data)
    return cachedConfig
  }
  catch (error: unknown) {
    if (error instanceof ConfigValidationError) {
      throw error
    }
    if (content?.includes('"accountRouting"')) {
      cachedConfig = {}
      throw new ConfigValidationError(
        `config.json accountRouting could not be parsed: ${(error as Error).message}`,
      )
    }
    if (content?.includes('"m365"')) {
      cachedConfig = {}
      throw new ConfigValidationError(
        `config.json m365 could not be parsed: ${(error as Error).message}`,
      )
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      cachedConfig = {}
      return {}
    }

    consola.warn(
      `Failed to parse config.json: ${(error as Error).message}. Using defaults.`,
    )
    cachedConfig = {}
    return {}
  }
}

function sanitizeConfig(config: ConfigFile): ConfigFile {
  if (!config.overloadFallbacks) {
    return config
  }

  const normalizedFallbacks: Record<string, string> = {}
  const invalidSources: string[] = []
  for (const [source, target] of Object.entries(config.overloadFallbacks)) {
    const normalizedSource = source.trim()
    const normalizedTarget = target.trim()
    if (!normalizedSource || !normalizedTarget || normalizedSource === normalizedTarget) {
      invalidSources.push(source || '<blank>')
      continue
    }
    normalizedFallbacks[normalizedSource] = normalizedTarget
  }

  const overloadFallbacks: Record<string, string> = {}
  for (const [source, target] of Object.entries(normalizedFallbacks)) {
    if (normalizedFallbacks[target] === source) {
      invalidSources.push(source)
      continue
    }
    overloadFallbacks[source] = target
  }

  if (invalidSources.length > 0) {
    consola.warn(
      `config.json contains invalid overloadFallbacks entries: ${invalidSources.join(', ')}. Ignoring those entries.`,
    )
  }
  return { ...config, overloadFallbacks }
}

export function getCachedConfig(): ConfigFile {
  return cachedConfig
}

type ConfigFieldShape = typeof configFileSchema.shape

interface WriteConfigFieldOptions {
  configPath?: string
  failOnReadError?: boolean
}

export async function writeConfigField<K extends keyof ConfigFieldShape>(
  field: K,
  value: z.input<ConfigFieldShape[K]>,
  options: WriteConfigFieldOptions = {},
): Promise<void> {
  await updateConfigField(field, () => value, options)
}

/**
 * Writes one field computed from the value config.json holds for it now, so a
 * change made by another process sharing the profile is seen, not overwritten.
 * An error thrown by `update` leaves the file unchanged.
 */
export async function updateConfigField<K extends keyof ConfigFieldShape>(
  field: K,
  update: (stored: unknown) => z.input<ConfigFieldShape[K]>,
  options: WriteConfigFieldOptions = {},
): Promise<void> {
  const configPath = options.configPath ?? PATHS.CONFIG_PATH
  try {
    let existing: Record<string, unknown> = {}
    try {
      const content = await fs.readFile(configPath, 'utf8')
      if (content.trim()) {
        const parsed = JSON.parse(content) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('config.json is not a JSON object')
        }
        existing = parsed as Record<string, unknown>
      }
    }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (options.failOnReadError) {
          throw new Error(
            `Could not read existing config.json: ${(error as Error).message}.`,
            { cause: error },
          )
        }
        consola.warn(
          `Could not read existing config.json: ${
            (error as Error).message
          }. Starting fresh.`,
        )
      }
    }

    const value = update(existing[field])
    let fieldValue: unknown = value
    if (field === 'm365' && value !== undefined) {
      fieldValue = configFileSchema.shape.m365.parse({
        ...configFileSchema.shape.m365.parse(existing.m365),
        ...value as ConfigFile['m365'],
      })
    }
    else if (field === 'm365Targets' && value !== undefined) {
      fieldValue = configFileSchema.shape.m365Targets.parse(value)
    }
    else if (field === 'modelRewrites' && value !== undefined) {
      fieldValue = configFileSchema.shape.modelRewrites.parse(value)
    }
    const merged = { ...existing }
    if (fieldValue === undefined)
      delete merged[field]
    else
      merged[field] = fieldValue

    await writePrivateFileAtomically(
      configPath,
      JSON.stringify(merged, null, 2),
    )

    cachedConfig = sanitizeConfig(
      withoutLegacyGitHubToken(merged) as ConfigFile,
    )
  }
  catch (error: unknown) {
    consola.error(`Failed to write config.json: ${(error as Error).message}`)
    throw error
  }
}

function withoutLegacyGitHubToken(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized = { ...config }
  delete sanitized.githubToken
  return sanitized
}
