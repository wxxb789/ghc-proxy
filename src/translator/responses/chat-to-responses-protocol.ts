import type { ResponsesChatTool } from './chat-bridge-types'
import type {
  ResponseError,
  ResponseIncompleteDetails,
  ResponseMessagePhase,
  ResponseOutputCustomToolCall,
  ResponseOutputFunctionCall,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseOutputText,
  ResponsesPayload,
  ResponsesResult,
  ResponseUsage,
} from '~/types'

import { randomUUID } from 'node:crypto'
import { TranslationFailure } from '~/translator/anthropic/translation-issue'

export type RecordValue = Record<string, unknown>

export interface MessagePartState {
  kind: 'text' | 'refusal'
  contentIndex: number
  text: string
  added: boolean
}

export interface MessageState {
  kind: 'message'
  id: string
  outputIndex: number
  parts: Array<MessagePartState>
  phase?: ResponseMessagePhase
}

export interface ToolCallState {
  kind: 'tool'
  upstreamIndex: number
  upstreamId?: string
  name?: string
  arguments: string
  metadata?: ResponsesChatTool
  outputIndex?: number
  itemId?: string
  callId?: string
  emittedArgumentLength: number
}

export type OutputState = MessageState | ToolCallState

export interface ToolValidation {
  valid: boolean
  customInput?: string
}

interface FinishStatusMapping {
  kind: 'completed' | 'incomplete' | 'failed'
  incompleteDetails: ResponseIncompleteDetails | null
  message?: string
  errorKind?: string
}

export function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function makeResponseId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 24)}`
}

export function invalidUpstream(message: string, kind = 'invalid_upstream_response'): TranslationFailure {
  return new TranslationFailure(message, {
    status: 502,
    kind,
  })
}

export function safeErrorMessage(error: unknown): string {
  if (error instanceof TranslationFailure)
    return error.message
  return 'Upstream Chat Completions stream failed.'
}

function sanitizeUpstreamErrorMessage(value: string): string {
  const message = value.trim()
  if (!message || message.length > 240)
    return 'Upstream Chat Completions returned an error frame.'
  if (message.includes('{') || message.includes('}') || message.includes('[') || message.includes(']'))
    return 'Upstream Chat Completions returned an error frame.'
  return message
}

export function readOptionalString(record: RecordValue, key: string): string | undefined {
  if (!Object.hasOwn(record, key))
    return undefined
  const value = record[key]
  if (value === null || value === undefined)
    return undefined
  if (typeof value !== 'string' || value.length === 0)
    throw invalidUpstream(`Upstream Chat Completions field "${key}" is invalid.`, `invalid_${key}`)
  return value
}

export function readFiniteNumber(record: RecordValue, key: string): number | undefined {
  if (!Object.hasOwn(record, key))
    return undefined
  const value = record[key]
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw invalidUpstream(`Upstream Chat Completions field "${key}" is invalid.`, `invalid_${key}`)
  return value
}

function readNullableFiniteNumber(record: RecordValue, key: string): number | undefined {
  if (!Object.hasOwn(record, key))
    return undefined
  const value = record[key]
  if (value === null || value === undefined)
    return undefined
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw invalidUpstream(`Upstream Chat Completions field "${key}" is invalid.`, `invalid_${key}`)
  return value
}

export function readUpstreamError(chunk: RecordValue): string | undefined {
  if (chunk.type === 'error') {
    const error = chunk.error
    if (isRecord(error) && typeof error.message === 'string')
      return sanitizeUpstreamErrorMessage(error.message)
    if (typeof chunk.message === 'string')
      return sanitizeUpstreamErrorMessage(chunk.message)
    return 'Upstream Chat Completions returned an error frame.'
  }
  if (!Object.hasOwn(chunk, 'error'))
    return undefined
  const error = chunk.error
  if (isRecord(error) && typeof error.message === 'string')
    return sanitizeUpstreamErrorMessage(error.message)
  return 'Upstream Chat Completions returned an error frame.'
}

export function parseUpstreamUsage(value: unknown): ResponseUsage | undefined {
  if (value === undefined || value === null)
    return undefined
  if (!isRecord(value))
    throw invalidUpstream('Upstream Chat Completions usage is invalid.', 'invalid_upstream_usage')

  const promptTokens = readNullableFiniteNumber(value, 'prompt_tokens')
  const completionTokens = readNullableFiniteNumber(value, 'completion_tokens')
  const totalTokens = readNullableFiniteNumber(value, 'total_tokens')

  const promptDetails = value.prompt_tokens_details
  let cachedTokens: number | undefined
  if (promptDetails !== undefined && promptDetails !== null) {
    if (!isRecord(promptDetails))
      throw invalidUpstream('Upstream Chat Completions prompt token details are invalid.', 'invalid_upstream_usage')
    cachedTokens = readNullableFiniteNumber(promptDetails, 'cached_tokens')
  }

  const completionDetails = value.completion_tokens_details
  let reasoningTokens: number | undefined
  if (completionDetails !== undefined && completionDetails !== null) {
    if (!isRecord(completionDetails))
      throw invalidUpstream('Upstream Chat Completions completion token details are invalid.', 'invalid_upstream_usage')
    reasoningTokens = readNullableFiniteNumber(completionDetails, 'reasoning_tokens')
  }

  if (promptTokens === undefined || totalTokens === undefined)
    return undefined

  return {
    input_tokens: promptTokens,
    ...(completionTokens === undefined ? {} : { output_tokens: completionTokens }),
    total_tokens: totalTokens,
    ...(cachedTokens === undefined ? {} : { input_tokens_details: { cached_tokens: cachedTokens } }),
    ...(reasoningTokens === undefined ? {} : { output_tokens_details: { reasoning_tokens: reasoningTokens } }),
  }
}

export function mapFinishStatus(reason: string): FinishStatusMapping {
  switch (reason) {
    case 'stop':
    case 'tool_calls':
      return { kind: 'completed', incompleteDetails: null }
    case 'length':
      return { kind: 'incomplete', incompleteDetails: { reason: 'max_output_tokens' } }
    case 'content_filter':
      return { kind: 'incomplete', incompleteDetails: { reason: 'content_filter' } }
    case 'error':
      return {
        kind: 'failed',
        incompleteDetails: null,
        message: 'Upstream Chat Completions returned an error finish reason.',
        errorKind: 'upstream_chat_error',
      }
    default:
      return {
        kind: 'failed',
        incompleteDetails: null,
        message: 'Upstream Chat Completions returned an unsupported finish reason.',
        errorKind: 'unknown_finish_reason',
      }
  }
}

function parseFunctionArguments(raw: string): void {
  if (!raw.trim())
    throw invalidUpstream('Upstream function call arguments are empty.', 'invalid_upstream_tool_arguments')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  }
  catch {
    throw invalidUpstream('Upstream function call arguments are not complete JSON.', 'invalid_upstream_tool_arguments')
  }
  if (!isRecord(parsed))
    throw invalidUpstream('Upstream function call arguments must be a JSON object.', 'invalid_upstream_tool_arguments')
}

function parseCustomInput(raw: string): string {
  if (!raw.trim())
    throw invalidUpstream('Upstream custom tool arguments are empty.', 'invalid_custom_tool_call')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  }
  catch {
    throw invalidUpstream('Upstream custom tool arguments are not complete JSON.', 'invalid_custom_tool_call')
  }
  if (
    !isRecord(parsed)
    || Object.keys(parsed).length !== 1
    || !Object.hasOwn(parsed, 'input')
    || typeof parsed.input !== 'string'
  ) {
    throw invalidUpstream('Upstream custom tool arguments must contain a string input.', 'invalid_custom_tool_call')
  }
  return parsed.input
}

function matchesToolChoice(reference: RecordValue, tool: ResponsesChatTool): boolean {
  const sameNameAndNamespace = reference.name === tool.name
    && (reference.namespace == null || reference.namespace === tool.namespace)
  if (!sameNameAndNamespace)
    return false
  return reference.type === tool.type
    || (reference.type === 'function' && tool.type === 'custom' && tool.name === 'apply_patch')
}

function validateToolChoice(
  payload: ResponsesPayload,
  toolCalls: ReadonlyMap<number, ToolCallState>,
): void {
  const choice = payload.tool_choice
  let required = choice === 'required'
  let allowed: Array<RecordValue> | undefined
  if (isRecord(choice)) {
    if (choice.type === 'function' || choice.type === 'custom') {
      required = true
      allowed = [choice]
    }
    else if (choice.type === 'apply_patch') {
      required = true
      allowed = [{ type: 'custom', name: 'apply_patch' }]
    }
    else if (choice.type === 'allowed_tools') {
      required = choice.mode === 'required'
      if (!Array.isArray(choice.tools) || !choice.tools.every(isRecord))
        throw invalidUpstream('The translated allowed tool choice is invalid.', 'tool_choice_violation')
      allowed = choice.tools
    }
  }
  if (required && toolCalls.size === 0)
    throw invalidUpstream('Upstream Chat Completions omitted a required tool call.', 'tool_choice_violation')
  if (!allowed)
    return
  for (const state of toolCalls.values()) {
    const tool = state.metadata
    if (!tool || !allowed.some(reference => matchesToolChoice(reference, tool))) {
      throw invalidUpstream('Upstream Chat Completions returned a tool outside tool_choice.', 'tool_choice_violation')
    }
  }
}

export function validateToolCalls(
  payload: ResponsesPayload,
  toolCalls: ReadonlyMap<number, ToolCallState>,
  status: 'completed' | 'incomplete' | 'failed',
): Map<ToolCallState, ToolValidation> {
  if (status === 'completed')
    validateToolChoice(payload, toolCalls)
  if (payload.parallel_tool_calls === false && toolCalls.size > 1) {
    throw invalidUpstream(
      'Upstream Chat Completions returned multiple tool calls while parallel_tool_calls was disabled.',
      'parallel_tool_calls_violation',
    )
  }
  if (payload.tool_choice === 'none' && toolCalls.size > 0) {
    throw invalidUpstream(
      'Upstream Chat Completions returned a tool call while tool_choice was none.',
      'tool_choice_violation',
    )
  }

  const validations = new Map<ToolCallState, ToolValidation>()
  for (const state of toolCalls.values()) {
    if (!state.name || !state.upstreamId || !state.metadata || state.outputIndex === undefined) {
      if (status === 'completed')
        throw invalidUpstream('Upstream Chat Completions returned an incomplete tool call identity.', 'missing_upstream_tool_identity')
      continue
    }

    if (status === 'failed') {
      validations.set(state, { valid: false })
      continue
    }

    if (state.metadata.type === 'custom') {
      try {
        const customInput = parseCustomInput(state.arguments)
        validations.set(state, { valid: true, customInput })
      }
      catch (error) {
        if (status === 'completed')
          throw error
        validations.set(state, { valid: false })
      }
      continue
    }

    try {
      parseFunctionArguments(state.arguments)
      validations.set(state, { valid: true })
    }
    catch (error) {
      if (status === 'completed')
        throw error
      validations.set(state, { valid: false })
    }
  }
  return validations
}

export function buildTextBlock(text: string): ResponseOutputText {
  return {
    type: 'output_text',
    text,
    annotations: [],
  }
}

export function buildMessageItem(
  state: MessageState,
  status: 'in_progress' | 'completed' | 'incomplete',
): ResponseOutputMessage {
  return {
    id: state.id,
    type: 'message',
    role: 'assistant',
    status,
    content: state.parts.map((part) => {
      if (part.kind === 'text')
        return buildTextBlock(part.text)
      return { type: 'refusal', refusal: part.text }
    }),
    ...(state.phase ? { phase: state.phase } : {}),
  }
}

export function buildToolItem(
  state: ToolCallState,
  status: 'in_progress' | 'completed' | 'incomplete',
  validation: ToolValidation,
): ResponseOutputFunctionCall | ResponseOutputCustomToolCall {
  const metadata = state.metadata
  const name = metadata?.name ?? state.name ?? ''
  const namespace = metadata?.namespace
  if (metadata?.type === 'custom') {
    return {
      id: state.itemId,
      type: 'custom_tool_call',
      call_id: state.callId ?? state.itemId ?? '',
      name,
      input: validation.valid
        ? (validation.customInput ?? state.arguments)
        : (status === 'in_progress' ? '' : state.arguments),
      ...(namespace ? { namespace } : {}),
      status,
    }
  }
  return {
    id: state.itemId,
    type: 'function_call',
    call_id: state.callId ?? state.itemId ?? '',
    name,
    arguments: validation.valid || status !== 'in_progress' ? state.arguments : '',
    ...(namespace ? { namespace } : {}),
    status,
  }
}

export function buildOutputItems(
  outputStates: ReadonlyArray<OutputState>,
  status: 'completed' | 'incomplete' | 'failed',
  validations: ReadonlyMap<ToolCallState, ToolValidation>,
): Array<ResponseOutputItem> {
  const itemStatus = status === 'completed' ? 'completed' : 'incomplete'
  const output: Array<ResponseOutputItem> = []
  for (const state of outputStates) {
    if (state.kind === 'message') {
      output.push(buildMessageItem(state, itemStatus))
    }
    else {
      const validation = validations.get(state) ?? { valid: false }
      if (state.outputIndex !== undefined && state.itemId && state.metadata && state.name && state.upstreamId) {
        output.push(buildToolItem(state, itemStatus, validation))
      }
    }
  }
  return output
}

export function buildResponsesResult(params: {
  responseId: string
  createdAt: number
  model: string
  payload: ResponsesPayload
  status: 'in_progress' | 'completed' | 'incomplete' | 'failed'
  output: Array<ResponseOutputItem>
  outputText: string
  usage: ResponseUsage | null
  error: ResponseError | null
  incompleteDetails: ResponseIncompleteDetails | null
}): ResponsesResult {
  const { payload } = params
  return {
    id: params.responseId,
    object: 'response',
    created_at: params.createdAt,
    model: params.model,
    previous_response_id: payload.previous_response_id ?? null,
    conversation: payload.conversation ?? null,
    output: params.output,
    output_text: params.outputText,
    status: params.status,
    usage: params.usage,
    error: params.error,
    incomplete_details: params.incompleteDetails,
    instructions: payload.instructions ?? null,
    metadata: payload.metadata ?? null,
    parallel_tool_calls: payload.parallel_tool_calls ?? true,
    temperature: payload.temperature ?? null,
    tool_choice: payload.tool_choice ?? 'auto',
    tools: payload.tools ?? [],
    top_p: payload.top_p ?? null,
    truncation: payload.truncation ?? null,
    store: payload.store ?? null,
    user: payload.user ?? null,
    service_tier: payload.service_tier ?? null,
  }
}
