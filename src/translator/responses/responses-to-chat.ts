import type {
  ResponsesChatRequest,
  ResponsesChatTool,
} from './chat-bridge-types'
import type { ParsedInputItem } from './responses-to-chat-input'
import type { ToolDescriptor } from './responses-to-chat-validation'
import type {
  CapiChatCompletionsPayload,
  CapiExecutionPlan,
  CapiRequestContext,
  CapiResponseFormat,
} from '~/core/capi'
import type { ConversationRequest } from '~/core/conversation'
import type { TranslationIssue } from '~/translator/anthropic/translation-issue'
import type {
  Model,
  ResponsesPayload,
} from '~/types'

import { buildCapiExecutionPlan } from '~/core/capi'
import { applyChatCompletionsTokenParam } from '~/transform/parameter-filter'
import { TranslationContext } from '~/translator/anthropic/translation-policy'
import { isRecord } from '~/util/record'
import {
  addHistoricalDescriptors,
  buildTurns,
  containsImage,
  hasParallelBatch,
  parseInputItems,
} from './responses-to-chat-input'
import {
  applyStrictToPlan,
  createAliasRegistry,
  parseToolDeclarations,
  toConversationTools,
  translateToolChoice,
} from './responses-to-chat-tools'
import {
  assertKnownKeys,
  failResponsesBridge,
  recordBridgeIssue,
  requiredString,
  requiredText,
  SIMPLE_FORMAT_KEYS,
} from './responses-to-chat-validation'

const PAYLOAD_KEYS = new Set([
  'background',
  'model',
  'instructions',
  'input',
  'conversation',
  'previous_response_id',
  'tools',
  'tool_choice',
  'temperature',
  'top_p',
  'top_k',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'stream',
  'stream_options',
  'safety_identifier',
  'prompt_cache_key',
  'prompt_cache_options',
  'prompt_cache_retention',
  'truncation',
  'parallel_tool_calls',
  'store',
  'user',
  'prompt',
  'text',
  'reasoning',
  'context_management',
  'include',
  'service_tier',
  'client_metadata',
])

const TEXT_KEYS = new Set(['format', 'verbosity'])
const JSON_SCHEMA_KEYS = new Set(['type', 'name', 'schema', 'description', 'strict'])
const REASONING_CONFIG_KEYS = new Set(['effort', 'generate_summary', 'summary'])
const STREAM_OPTIONS_KEYS = new Set(['include_obfuscation'])

interface ResponsesToChatOptions {
  requestContext?: Partial<CapiRequestContext>
  allowApplyPatchGrammar?: boolean
}

function validateModelCapabilities(
  payload: ResponsesPayload,
  model: Model,
  tools: Array<ToolDescriptor>,
  items: Array<ParsedInputItem>,
): void {
  if (model.capabilities.supports.tool_calls !== true
    && (tools.length > 0 || items.some(item => item.kind === 'call' || item.kind === 'output'))) {
    failResponsesBridge('unsupported_tool_calls', `Model ${model.id} does not advertise Chat tool calls.`)
  }
  if (
    model.capabilities.supports.parallel_tool_calls !== true
    && (payload.parallel_tool_calls === true || hasParallelBatch(items))
  ) {
    failResponsesBridge('unsupported_parallel_tool_calls', `Model ${model.id} does not advertise parallel tool calls.`)
  }
  if (payload.stream === true && model.capabilities.supports.streaming === false) {
    failResponsesBridge('unsupported_streaming', `Model ${model.id} does not advertise streaming.`)
  }
  if (model.capabilities.supports.vision !== true && containsImage(items)) {
    failResponsesBridge('unsupported_vision', `Model ${model.id} does not advertise vision input.`)
  }
}

function validatePayloadIntent(
  payload: ResponsesPayload,
  context: TranslationContext,
): void {
  assertKnownKeys(payload, PAYLOAD_KEYS, 'payload')
  if (payload.background) {
    failResponsesBridge('unsupported_background', 'background=true is not supported by the Chat bridge.')
  }
  if (payload.conversation || payload.previous_response_id) {
    failResponsesBridge('unsupported_responses_state', 'conversation and previous_response_id must be resolved by the local emulator before Chat translation.')
  }
  if (payload.store) {
    failResponsesBridge('unsupported_responses_state', 'store=true requires the local Responses emulator and is not sent to Chat.')
  }
  if (payload.prompt) {
    failResponsesBridge('unsupported_prompt', 'Server-side prompt templates are not resolved by the Chat bridge.')
  }
  if (payload.max_tool_calls !== undefined && payload.max_tool_calls !== null) {
    failResponsesBridge('unsupported_max_tool_calls', 'max_tool_calls has no Chat Completions equivalent.')
  }
  if (payload.safety_identifier !== undefined && payload.safety_identifier !== null) {
    failResponsesBridge('unsupported_safety_identifier', 'safety_identifier has no safe Chat Completions equivalent.')
  }
  if (payload.prompt_cache_options !== undefined && payload.prompt_cache_options !== null) {
    failResponsesBridge('unsupported_prompt_cache_options', 'prompt_cache_options cannot be guaranteed through Chat Completions.')
  }
  if (payload.prompt_cache_retention !== undefined && payload.prompt_cache_retention !== null) {
    failResponsesBridge('unsupported_prompt_cache_retention', 'prompt_cache_retention cannot be guaranteed through Chat Completions.')
  }
  if (payload.truncation === 'auto') {
    failResponsesBridge('unsupported_truncation', 'truncation=auto cannot be represented through Chat Completions.')
  }
  if (payload.context_management !== undefined && payload.context_management !== null && payload.context_management.length > 0) {
    failResponsesBridge('unsupported_responses_compaction', 'context_management cannot be represented through Chat Completions.')
  }
  if (payload.service_tier !== undefined && payload.service_tier !== null) {
    failResponsesBridge('unsupported_service_tier', 'service_tier has no safe Chat Completions mapping.')
  }
  if (payload.client_metadata !== undefined && payload.client_metadata !== null) {
    recordBridgeIssue(context, 'lossy_client_metadata_omitted', 'client_metadata was treated as a harmless hint and omitted from Chat.')
  }
  if (payload.prompt_cache_key !== undefined && payload.prompt_cache_key !== null) {
    recordBridgeIssue(context, 'lossy_prompt_cache_key', 'prompt_cache_key was accepted as advisory metadata and omitted from Chat.')
  }
  if (payload.stream_options !== undefined && payload.stream_options !== null) {
    assertKnownKeys(payload.stream_options, STREAM_OPTIONS_KEYS, 'stream_options')
    if (payload.stream_options.include_obfuscation !== undefined && payload.stream_options.include_obfuscation !== null) {
      recordBridgeIssue(context, 'lossy_stream_obfuscation', 'stream_options.include_obfuscation is not representable through Chat.')
    }
  }
  if (payload.reasoning !== undefined && payload.reasoning !== null) {
    assertKnownKeys(payload.reasoning, REASONING_CONFIG_KEYS, 'reasoning')
    if (payload.reasoning.summary !== undefined && payload.reasoning.summary !== null) {
      recordBridgeIssue(context, 'lossy_reasoning_summary', 'reasoning.summary is advisory and has no Chat equivalent.')
    }
    if (payload.reasoning.generate_summary !== undefined && payload.reasoning.generate_summary !== null) {
      recordBridgeIssue(context, 'lossy_reasoning_summary', 'reasoning.generate_summary is advisory and has no Chat equivalent.')
    }
  }
  if (payload.include !== undefined && payload.include !== null) {
    for (const include of payload.include) {
      if (include === 'reasoning.encrypted_content') {
        recordBridgeIssue(context, 'lossy_reasoning_include', 'include=reasoning.encrypted_content is advisory and cannot be emitted by Chat.')
      }
      else {
        failResponsesBridge('unsupported_include', `include=${include} cannot be represented through Chat Completions.`)
      }
    }
  }
  if (payload.text !== undefined && payload.text !== null) {
    if (!isRecord(payload.text)) {
      failResponsesBridge('unsupported_responses_field', 'text must be an object when provided.')
    }
    assertKnownKeys(payload.text, TEXT_KEYS, 'text')
    if (payload.text.verbosity !== undefined && payload.text.verbosity !== null) {
      recordBridgeIssue(context, 'lossy_text_verbosity', 'text.verbosity is advisory and was omitted from Chat.')
    }
  }
}

function responseFormatFor(
  payload: ResponsesPayload,
  model: Model,
): CapiResponseFormat | undefined {
  const rawText = payload.text
  if (rawText === undefined || rawText === null || rawText.format === undefined || rawText.format === null) {
    return undefined
  }
  if (!isRecord(rawText.format)) {
    failResponsesBridge('unsupported_structured_output', 'text.format must be an object when provided.')
  }
  const format = rawText.format
  const type = requiredString(format.type, 'text.format.type')
  assertKnownKeys(format, type === 'json_schema' ? JSON_SCHEMA_KEYS : SIMPLE_FORMAT_KEYS, 'text.format')
  if (type === 'text') {
    return undefined
  }
  if (type === 'json_object') {
    return { type: 'json_object' }
  }
  if (type !== 'json_schema') {
    failResponsesBridge('unsupported_structured_output', `text.format.type=${type} is not supported by Chat.`)
  }
  if (model.capabilities.supports.structured_outputs !== true) {
    failResponsesBridge('unsupported_structured_output', `JSON Schema output is not advertised by model ${model.id}.`)
  }
  const name = requiredString(format.name, 'text.format.name')
  const schema = format.schema
  if (!isRecord(schema)) {
    failResponsesBridge('unsupported_structured_output', 'text.format.schema must be a JSON object.')
  }
  const descriptionValue = format.description ?? undefined
  const description = descriptionValue === undefined
    ? undefined
    : requiredText(descriptionValue, 'text.format.description')
  const strict = format.strict ?? undefined
  if (strict !== undefined && typeof strict !== 'boolean') {
    failResponsesBridge('unsupported_structured_output', 'text.format.strict must be boolean when provided.')
  }
  return {
    type: 'json_schema',
    json_schema: {
      name,
      schema,
      ...(description !== undefined ? { description } : {}),
      ...(strict !== undefined ? { strict } : {}),
    },
  }
}

function addCapiOnlyFields(
  plan: CapiExecutionPlan,
  payload: ResponsesPayload,
  model: Model,
  responseFormat: CapiResponseFormat | undefined,
  reasoningEffort: string | undefined,
): void {
  const capi = plan.payload
  if (payload.parallel_tool_calls !== undefined && payload.parallel_tool_calls !== null) {
    capi.parallel_tool_calls = payload.parallel_tool_calls
    plan.tokenCountPayload.parallel_tool_calls = payload.parallel_tool_calls
  }
  const topK = payload.top_k
  if (topK !== undefined && topK !== null) {
    capi.top_k = typeof topK === 'number' ? topK : failResponsesBridge('invalid_responses_field', 'top_k must be numeric.')
    plan.tokenCountPayload.top_k = capi.top_k
  }
  if (responseFormat !== undefined) {
    capi.response_format = responseFormat
    plan.tokenCountPayload.response_format = responseFormat
  }
  if (reasoningEffort !== undefined) {
    capi.reasoning_effort = reasoningEffort as CapiChatCompletionsPayload['reasoning_effort']
    plan.tokenCountPayload.reasoning_effort = reasoningEffort as CapiChatCompletionsPayload['reasoning_effort']
  }
  applyChatCompletionsTokenParam(capi, model)
  applyChatCompletionsTokenParam(plan.tokenCountPayload, model)
}

export function translateResponsesToChat(
  payload: ResponsesPayload,
  model: Model,
  options: ResponsesToChatOptions = {},
): ResponsesChatRequest {
  const context = new TranslationContext()
  validatePayloadIntent(payload, context)
  const parsedTools = parseToolDeclarations(
    payload,
    model,
    context,
    options.allowApplyPatchGrammar ?? false,
  )
  const parsedItems = parseInputItems(payload, context)
  addHistoricalDescriptors(parsedItems, parsedTools.byKey)
  validateModelCapabilities(payload, model, parsedTools.ordered, parsedItems)
  const aliases = createAliasRegistry(parsedTools.byKey)
  const toolChoice = translateToolChoice(
    payload.tool_choice,
    parsedTools.byKey,
    aliases,
    options.allowApplyPatchGrammar ?? false,
  )
  const turns = buildTurns(payload.instructions, parsedItems, aliases, parsedTools.byKey)
  const effort = payload.reasoning?.effort ?? undefined
  if (effort) {
    const advertised = model.capabilities.supports.reasoning_effort
    if (!advertised?.includes(effort)) {
      failResponsesBridge('unsupported_reasoning_effort', `reasoning.effort=${effort} is not advertised by model ${model.id}.`)
    }
  }
  const responseFormat = responseFormatFor(payload, model)
  const conversation: ConversationRequest = {
    model: model.id,
    turns,
    maxTokens: Object.hasOwn(payload, 'max_output_tokens')
      ? (payload.max_output_tokens ?? undefined)
      : model.capabilities.limits.max_output_tokens,
    stream: payload.stream ?? undefined,
    temperature: payload.temperature,
    topP: payload.top_p,
    userId: payload.user ?? undefined,
    tools: toConversationTools(parsedTools.ordered, aliases, toolChoice.allowedKeys),
    toolChoice: toolChoice.choice,
  }
  if (effort && effort !== 'none' && effort !== 'minimal') {
    conversation.outputEffort = effort as NonNullable<ConversationRequest['outputEffort']>
  }

  const plan = buildCapiExecutionPlan(conversation, {
    resolveModel: () => model.id,
    requestContext: options.requestContext,
  })
  applyStrictToPlan(
    plan,
    parsedTools.ordered.filter(descriptor => !toolChoice.allowedKeys || toolChoice.allowedKeys.has(descriptor.key)),
    aliases,
  )
  addCapiOnlyFields(plan, payload, model, responseFormat, effort)
  return {
    plan,
    toolMap: new Map<string, ResponsesChatTool>(aliases.entries()
      .filter(([, descriptor]) => descriptor.current && (!toolChoice.allowedKeys || toolChoice.allowedKeys.has(descriptor.key)))
      .map(([, descriptor]) => [
        aliases.aliasFor(descriptor.key),
        {
          type: descriptor.type,
          name: descriptor.name,
          ...(descriptor.namespace ? { namespace: descriptor.namespace } : {}),
        },
      ])),
    issues: context.getIssues() as Array<TranslationIssue>,
  }
}
