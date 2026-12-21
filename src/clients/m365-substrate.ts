import type { M365ProviderEndpointConfig } from '~/lib/provider-config'
import type { AnthropicMessagesPayload } from '~/translator'
import type { ModelsResponse } from '~/types'

import { createHash, randomUUID } from 'node:crypto'

import { throwInvalidRequestError } from '~/lib/error'
import { MESSAGES_ENDPOINT } from '~/state/model-cache'

type SubstrateModel = NonNullable<M365ProviderEndpointConfig['models']>[number]

const DEFAULT_MODELS: readonly SubstrateModel[] = [
  model('Opus 5.5', 'prod', 'adaptive', 16_384, 800_000),
  model('Sonnet 5.5', 'prod', 'adaptive', 16_384, 200_000),
  model('Haiku 5.5', 'prod', 'adaptive', 8_192, 200_000),
  model('Fable 5', 'dev', 'adaptive', 16_384, 200_000),
  model('Opus 5', 'prod', 'adaptive', 16_384, 800_000),
  model('Sonnet 5', 'prod', 'adaptive', 16_384, 200_000),
  model('Opus 4.8', 'prod', 'adaptive', 16_384, 800_000),
  model('Opus 4.7', 'prod', 'adaptive', 16_384, 800_000),
  model('Opus 4.6', 'dev', 'budget', 16_384, 800_000),
  model('Sonnet 4.6', 'dev', 'budget', 16_384, 200_000),
  model('Sonnet 4.5', 'dev', 'budget', 8_192, 200_000),
  model('Haiku 4.5', 'dev', 'budget', 8_192, 200_000),
]

function model(name: string, stage: 'prod' | 'dev', thinkingMode: 'adaptive' | 'budget', maxOutputTokens: number, contextWindow: number): SubstrateModel {
  const id = `claude-${name.toLowerCase().replaceAll(' ', '-')}`
  return { id, upstreamModel: `${stage}-anthropic-${id.replaceAll('.', '-')}`, displayName: `Claude ${name}`, thinkingMode, maxOutputTokens, contextWindow }
}

function models(config: M365ProviderEndpointConfig): readonly SubstrateModel[] {
  return config.models ?? DEFAULT_MODELS
}

export function substrateCatalog(config: M365ProviderEndpointConfig): ModelsResponse {
  return {
    object: 'list',
    data: models(config).map(model => ({
      id: model.id,
      name: model.displayName ?? model.id,
      object: 'model',
      vendor: 'anthropic',
      version: model.id.split('-').at(-1) ?? '',
      preview: false,
      model_picker_enabled: true,
      supported_endpoints: [MESSAGES_ENDPOINT],
      capabilities: {
        family: model.id,
        object: 'model_capabilities',
        type: 'chat',
        tokenizer: 'cl100k_base',
        limits: {
          ...(model.maxOutputTokens !== undefined && { max_output_tokens: model.maxOutputTokens }),
          ...(model.contextWindow !== undefined && { max_context_window_tokens: model.contextWindow, max_prompt_tokens: model.contextWindow }),
        },
        supports: {
          tool_calls: true,
          parallel_tool_calls: true,
          streaming: true,
          ...(model.thinkingMode !== undefined && { reasoning_effort: ['low', 'medium', 'high', 'max'] }),
        },
      },
    })),
  }
}

const UUID_RE = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

export function deriveSubstrateSessionId(seed?: string): string {
  const value = seed?.trim()
  if (!value)
    return randomUUID()
  if (UUID_RE.test(value))
    return value
  const hex = createHash('sha256').update(value).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function substrateHeaders(
  config: M365ProviderEndpointConfig,
  token: string,
  upstreamModel: string,
  sessionId: string,
  anthropicVersion = '2023-06-01',
): Record<string, string> {
  return {
    'Authorization': `Bearer ${token}`,
    'content-type': 'application/json',
    'accept': 'application/json',
    'anthropic-version': anthropicVersion.trim() || '2023-06-01',
    'X-ModelType': upstreamModel,
    'x-llm-models': upstreamModel,
    'x-llm-service-tier': config.serviceTier ?? 'default',
    'x-metadata-tenant-id': config.tenantId,
    'x-sticky-route-session-ticket': sessionId,
    'X-SessionId': sessionId,
    'X-InteractionId': randomUUID(),
    'X-Taxonomy-Experience': config.taxonomy?.experience ?? 'AppCopilots',
    'X-Taxonomy-Agent': config.taxonomy?.agent ?? 'LLMAPISampleApp',
    'X-Taxonomy-InferenceStep': config.taxonomy?.inferenceStep ?? 'InferenceTest',
    'X-Taxonomy-TrafficType': config.taxonomy?.trafficType ?? 'Test',
  }
}

const BUDGET = { low: 1024, medium: 4096, high: 8192, max: 16_384 }

function budgetEffort(budget: number) {
  if (budget <= BUDGET.low)
    return 'low'
  if (budget <= BUDGET.medium)
    return 'medium'
  return budget <= BUDGET.high ? 'high' : 'max'
}

export function prepareSubstrateMessages(config: M365ProviderEndpointConfig, payload: AnthropicMessagesPayload) {
  const { model: id, ...body } = payload
  const model = models(config).find(model => model.id === id)
  if (!model)
    throwInvalidRequestError(`Model ${id} is not configured for the M365 Substrate endpoint.`, 'model')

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
    if (thinking?.type === 'adaptive' || (!thinking && effort)) {
      const budget = Math.min(BUDGET[effort ?? 'medium'], body.max_tokens - 1)
      if (budget < BUDGET.low)
        throwInvalidRequestError('Substrate extended thinking requires max_tokens above 1024.', 'max_tokens')
      body.thinking = { type: 'enabled', budget_tokens: budget }
    }
    else if (thinking?.type === 'enabled' && thinking.budget_tokens >= body.max_tokens) {
      const budget = body.max_tokens - 1
      if (budget < BUDGET.low)
        throwInvalidRequestError('Substrate extended thinking requires max_tokens above 1024.', 'max_tokens')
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
  return { upstreamModel: model.upstreamModel, body }
}
