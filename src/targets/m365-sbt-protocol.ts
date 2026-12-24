import type { M365ProviderEndpointConfig } from '~/lib/provider-config'
import type { ModelsResponse } from '~/types'
import type { AnthropicMessagesPayload } from '~/types/anthropic'

import { createHash, randomUUID } from 'node:crypto'

import { CHAT_COMPLETIONS_ENDPOINT, MESSAGES_ENDPOINT, RESPONSES_ENDPOINT } from '~/core/capabilities'
import { throwInvalidRequestError } from '~/lib/error'
import { normalizeModelId } from '~/state/model-cache'

type SbtModel = NonNullable<M365ProviderEndpointConfig['models']>[number]
type SbtApi = NonNullable<SbtModel['api']>

const MESSAGES_REASONING_EFFORTS = ['low', 'medium', 'high', 'max']
// Probed 2026-12-24 on SBT `/responses`: every GPT model accepts these and
// rejects `minimal`; only gpt-6-luna also accepts `none`.
const OPENAI_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// Official Anthropic Messages API context windows and max output token limits
// (https://platform.claude.com/docs/en/models/overview).
const DEFAULT_MODELS: readonly SbtModel[] = [
  model('Opus 5.5', 'prod', 'adaptive', 128_000, 1_000_000),
  model('Sonnet 5.5', 'prod', 'adaptive', 128_000, 1_000_000),
  model('Haiku 5.5', 'prod', 'adaptive', 128_000, 1_000_000),
  model('Fable 5', 'dev', 'adaptive', 128_000, 1_000_000),
  model('Opus 5', 'prod', 'adaptive', 128_000, 1_000_000),
  model('Sonnet 5', 'prod', 'adaptive', 128_000, 1_000_000),
  model('Opus 4.8', 'prod', 'adaptive', 128_000, 1_000_000),
  model('Opus 4.7', 'prod', 'adaptive', 128_000, 1_000_000),
  model('Opus 4.6', 'dev', 'budget', 128_000, 1_000_000),
  model('Sonnet 4.6', 'dev', 'budget', 128_000, 1_000_000),
  model('Sonnet 4.5', 'dev', 'budget', 64_000, 200_000),
  model('Haiku 4.5', 'dev', 'budget', 64_000, 200_000),
]

function model(name: string, stage: 'prod' | 'dev', thinkingMode: 'adaptive' | 'budget', maxOutputTokens: number, contextWindow: number): SbtModel {
  const id = `claude-${name.toLowerCase().replaceAll(' ', '-')}`
  return { id, upstreamModel: `${stage}-anthropic-${normalizeModelId(id)}`, displayName: `Claude ${name}`, thinkingMode, maxOutputTokens, contextWindow }
}

function models(config: M365ProviderEndpointConfig): readonly SbtModel[] {
  return config.models ?? DEFAULT_MODELS
}

export function sbtCatalog(config: M365ProviderEndpointConfig): ModelsResponse {
  return {
    object: 'list',
    data: models(config).map((model) => {
      const openai = model.api === 'openai'
      const reasoningEfforts = openai
        ? OPENAI_REASONING_EFFORTS
        : model.thinkingMode !== undefined ? MESSAGES_REASONING_EFFORTS : undefined
      return {
        id: model.id,
        name: model.displayName ?? model.id,
        object: 'model',
        vendor: openai ? 'openai' : 'anthropic',
        version: model.id.split('-').at(-1) ?? '',
        preview: false,
        model_picker_enabled: true,
        supported_endpoints: openai ? [RESPONSES_ENDPOINT, CHAT_COMPLETIONS_ENDPOINT] : [MESSAGES_ENDPOINT],
        capabilities: {
          family: model.id,
          object: 'model_capabilities',
          type: 'chat',
          tokenizer: openai ? 'o200k_base' : 'cl100k_base',
          limits: {
            ...(model.maxOutputTokens !== undefined && { max_output_tokens: model.maxOutputTokens }),
            ...(model.contextWindow !== undefined && { max_context_window_tokens: model.contextWindow, max_prompt_tokens: model.contextWindow }),
          },
          supports: {
            tool_calls: true,
            parallel_tool_calls: true,
            streaming: true,
            ...(reasoningEfforts && { reasoning_effort: reasoningEfforts }),
          },
        },
      }
    }),
  }
}

function findSbtModel(config: M365ProviderEndpointConfig, id: string, api: SbtApi): SbtModel {
  const configured = models(config)
  const normalizedId = normalizeModelId(id)
  const model = configured.find(entry => entry.id === id)
    ?? configured.find(entry => normalizeModelId(entry.id) === normalizedId)
  if (!model)
    throwInvalidRequestError(`Model ${id} is not configured for the M365 SBT endpoint.`, 'model')
  if ((model.api ?? 'messages') !== api) {
    throwInvalidRequestError(
      api === 'openai'
        ? `Model ${id} serves Anthropic Messages on the M365 SBT endpoint; use /v1/messages.`
        : `Model ${id} serves OpenAI Responses and Chat Completions on the M365 SBT endpoint; use /v1/responses or /v1/chat/completions.`,
      'model',
    )
  }
  return model
}

/**
 * Resolves an OpenAI-protocol SBT model. SBT routes on `X-ModelType`; the body
 * model is replaced by the upstream ID only when `sendModelInBody` is set.
 */
export function prepareSbtOpenAI<T extends { model: string }>(config: M365ProviderEndpointConfig, payload: T) {
  const { upstreamModel } = findSbtModel(config, payload.model, 'openai')
  const { model: _model, ...rest } = payload
  const body: Omit<T, 'model'> & { model?: string } = rest
  if (config.sendModelInBody)
    body.model = upstreamModel
  return { upstreamModel, body }
}

const UUID_RE = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

export function deriveSbtSessionId(seed?: string): string {
  const value = seed?.trim()
  if (!value)
    return randomUUID()
  if (UUID_RE.test(value))
    return value
  const hex = createHash('sha256').update(value).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export interface SbtHeaderOptions {
  anthropicVersion?: string
  interactionId?: string
  correlationVector?: string
}

function validUuid(value?: string): string | undefined {
  const trimmed = value?.trim()
  return trimmed && UUID_RE.test(trimmed) ? trimmed.toLowerCase() : undefined
}

export function sbtHeaders(
  config: M365ProviderEndpointConfig,
  token: string,
  upstreamModel: string,
  sessionId: string,
  options: SbtHeaderOptions = {},
): Record<string, string> {
  const anthropicVersion = options.anthropicVersion?.trim() || '2023-06-01'
  const interactionId = validUuid(options.interactionId) ?? randomUUID()
  const stickyTicket = config.stickyRoute === 'opt-out' ? 'opt-out' : sessionId
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${token}`,
    'content-type': 'application/json',
    'accept': 'application/json',
    'anthropic-version': anthropicVersion,
    'X-ModelType': upstreamModel,
    'x-llm-models': upstreamModel,
    'x-llm-service-tier': config.serviceTier ?? 'default',
    'x-metadata-tenant-id': config.tenantId,
    'x-sticky-route-session-ticket': stickyTicket,
    'X-SessionId': sessionId,
    'X-InteractionId': interactionId,
    'X-CV': options.correlationVector?.trim() || randomUUID(),
    'X-Taxonomy-Experience': config.taxonomy?.experience ?? 'AppCopilots',
    'X-Taxonomy-Agent': config.taxonomy?.agent ?? 'LLMAPISampleApp',
    'X-Taxonomy-InferenceStep': config.taxonomy?.inferenceStep ?? 'InferenceTest',
    'X-Taxonomy-TrafficType': config.taxonomy?.trafficType ?? 'Test',
  }
  if (config.scenarioGuid)
    headers['X-ScenarioGUID'] = config.scenarioGuid
  return headers
}

const BUDGET = { low: 1024, medium: 4096, high: 8192, max: 16_384 }

function budgetEffort(budget: number) {
  if (budget <= BUDGET.low)
    return 'low'
  if (budget <= BUDGET.medium)
    return 'medium'
  return budget <= BUDGET.high ? 'high' : 'max'
}

export function prepareSbtMessages(config: M365ProviderEndpointConfig, payload: AnthropicMessagesPayload) {
  const { model: id, ...rest } = payload
  const body: typeof rest & { model?: string } = rest
  const model = findSbtModel(config, id, 'messages')

  const stripEffort = () => {
    if (!body.output_config || !('effort' in body.output_config))
      return
    const { effort: _effort, ...outputConfig } = body.output_config
    if (Object.keys(outputConfig).length > 0)
      body.output_config = outputConfig
    else
      delete body.output_config
  }

  const rawEffort = body.output_config?.effort
  const effort = rawEffort === 'xhigh' ? 'max' : rawEffort ?? undefined
  const thinking = body.thinking
  if (rawEffort === null)
    stripEffort()
  if (thinking?.type === 'disabled') {
    stripEffort()
  }
  else if (model.thinkingMode === 'adaptive') {
    if (thinking?.type === 'enabled' || effort) {
      body.thinking = { type: 'adaptive' }
      body.output_config = { ...body.output_config, effort: effort ?? budgetEffort(thinking?.type === 'enabled' ? thinking.budget_tokens : BUDGET.medium) }
    }
  }
  else if (model.thinkingMode === 'budget') {
    let budget: number | undefined
    if (thinking?.type === 'adaptive' || (!thinking && effort)) {
      budget = Math.min(BUDGET[effort ?? 'medium'], body.max_tokens - 1)
    }
    else if (thinking?.type === 'enabled' && thinking.budget_tokens >= body.max_tokens) {
      budget = body.max_tokens - 1
    }
    if (budget !== undefined) {
      if (budget < BUDGET.low)
        throwInvalidRequestError('SBT extended thinking requires max_tokens above 1024.', 'max_tokens')
      body.thinking = { type: 'enabled', budget_tokens: budget }
    }
    stripEffort()
  }
  else if (rawEffort === 'xhigh' && body.output_config) {
    body.output_config = { ...body.output_config, effort: 'max' }
  }
  if (body.thinking?.type === 'adaptive' || body.thinking?.type === 'enabled') {
    delete body.temperature
    delete body.top_p
    delete body.top_k
  }
  if (config.sendModelInBody)
    body.model = model.upstreamModel
  return { upstreamModel: model.upstreamModel, body }
}
