import type { AliasRegistry } from './responses-to-chat-tools'
import type {
  RecordValue,
  ToolDescriptor,
  ToolKind,
} from './responses-to-chat-validation'
import type {
  ConversationBlock,
  ConversationImageBlock,
  ConversationTextBlock,
  ConversationTurn,
} from '~/core/conversation'
import type { TranslationContext } from '~/translator/anthropic/translation-policy'
import type { ResponsesPayload } from '~/types'

import { isRecord } from '~/util/record'
import {
  assertKnownKeys,
  failResponsesBridge,
  optionalString,
  recordBridgeIssue,
  requiredString,
  requiredText,
  toolKey,
} from './responses-to-chat-validation'

const HTTP_URL_RE = /^https?:\/\//i
const DATA_URL_RE = /^data:[^,]+,/i

const MESSAGE_KEYS = new Set(['type', 'id', 'role', 'content', 'status', 'phase', 'annotations', 'logprobs'])
const TEXT_CONTENT_KEYS = new Set(['type', 'text', 'prompt_cache_breakpoint', 'annotations', 'logprobs'])
const IMAGE_CONTENT_KEYS = new Set(['type', 'image_url', 'file_id', 'detail', 'prompt_cache_breakpoint', 'annotations', 'logprobs'])
const REFUSAL_CONTENT_KEYS = new Set(['type', 'refusal'])
const FUNCTION_CALL_KEYS = new Set(['type', 'id', 'call_id', 'name', 'namespace', 'arguments', 'status'])
const CUSTOM_CALL_KEYS = new Set(['type', 'id', 'call_id', 'name', 'namespace', 'input', 'status'])
const TOOL_OUTPUT_KEYS = new Set(['type', 'id', 'call_id', 'name', 'namespace', 'output', 'status'])
const REASONING_KEYS = new Set(['type', 'id', 'summary', 'encrypted_content', 'status'])
const COMPACTION_KEYS = new Set(['type', 'id', 'encrypted_content'])

interface ParsedMessageItem {
  kind: 'message'
  turn: ConversationTurn
}

interface ParsedCallItem {
  kind: 'call'
  callKind: ToolKind
  callId: string
  name: string
  namespace?: string
  argumentsText: string
  input: Record<string, unknown>
}

interface ParsedOutputItem {
  kind: 'output'
  outputKind: ToolKind
  callId: string
  name?: string
  namespace?: string
  content: Array<ConversationTextBlock | ConversationImageBlock>
}

export type ParsedInputItem = ParsedMessageItem | ParsedCallItem | ParsedOutputItem

function recordOutputMetadataIssue(
  value: unknown,
  context: TranslationContext,
): void {
  if (value === undefined || value === null) {
    return
  }
  if (!Array.isArray(value)) {
    failResponsesBridge('unsupported_responses_field', 'Responses output metadata must be an array when replayed as input.')
  }
  if (value.length > 0) {
    recordBridgeIssue(
      context,
      'lossy_response_item_metadata',
      'Responses output metadata was omitted from Chat input.',
    )
  }
}

function recordPromptCacheBreakpointIssue(
  value: unknown,
  path: string,
  context: TranslationContext,
): void {
  if (value === undefined || value === null) {
    return
  }
  if (!isRecord(value)) {
    failResponsesBridge('unsupported_responses_field', `${path}.prompt_cache_breakpoint must be an object.`)
  }
  assertKnownKeys(value, new Set(['mode']), `${path}.prompt_cache_breakpoint`)
  if (value.mode !== 'explicit') {
    failResponsesBridge('unsupported_responses_field', `${path}.prompt_cache_breakpoint.mode must be explicit.`)
  }
  recordBridgeIssue(
    context,
    'lossy_prompt_cache_breakpoint',
    `${path}.prompt_cache_breakpoint is advisory and was omitted from Chat input.`,
  )
}

function parseImageContent(
  content: RecordValue,
  path: string,
  context: TranslationContext,
): ConversationImageBlock {
  assertKnownKeys(content, IMAGE_CONTENT_KEYS, path)
  if (content.file_id !== undefined && content.file_id !== null) {
    failResponsesBridge('unsupported_input_file', `${path}.file_id cannot be resolved by the Chat bridge.`)
  }
  const url = requiredString(content.image_url, `${path}.image_url`)
  if (!HTTP_URL_RE.test(url) && !DATA_URL_RE.test(url)) {
    failResponsesBridge('unsupported_input_image', `${path}.image_url must be an HTTP(S) or data URL.`)
  }
  const detail = content.detail
  if (detail !== undefined && detail !== 'low' && detail !== 'high' && detail !== 'auto') {
    failResponsesBridge('unsupported_image_detail', `${path}.detail=${String(detail)} is not supported by Chat.`)
  }
  recordPromptCacheBreakpointIssue(content.prompt_cache_breakpoint, path, context)
  recordOutputMetadataIssue(content.annotations, context)
  recordOutputMetadataIssue(content.logprobs, context)
  return {
    kind: 'image',
    url,
    ...(detail ? { detail } : {}),
  }
}

function parseContentBlocks(
  content: unknown,
  path: string,
  context: TranslationContext,
): Array<ConversationTextBlock | ConversationImageBlock> {
  if (typeof content === 'string') {
    return [{ kind: 'text', text: content }]
  }
  if (content === undefined || content === null) {
    return [{ kind: 'text', text: '' }]
  }
  if (!Array.isArray(content)) {
    failResponsesBridge('unsupported_input_content', `${path} must be a string or content array.`)
  }
  if (content.length === 0) {
    return [{ kind: 'text', text: '' }]
  }

  return content.map((rawBlock, index) => {
    if (!isRecord(rawBlock))
      return failResponsesBridge('unsupported_input_content', `${path}[${index}] must be an object.`)
    const type = requiredString(rawBlock.type, `${path}[${index}].type`)
    if (type === 'input_text' || type === 'output_text') {
      assertKnownKeys(rawBlock, TEXT_CONTENT_KEYS, `${path}[${index}]`)
      recordOutputMetadataIssue(rawBlock.annotations, context)
      recordOutputMetadataIssue(rawBlock.logprobs, context)
      recordPromptCacheBreakpointIssue(rawBlock.prompt_cache_breakpoint, `${path}[${index}]`, context)
      return {
        kind: 'text',
        text: requiredText(rawBlock.text, `${path}[${index}].text`),
      }
    }
    if (type === 'refusal') {
      assertKnownKeys(rawBlock, REFUSAL_CONTENT_KEYS, `${path}[${index}]`)
      recordBridgeIssue(context, 'lossy_refusal_content', `${path}[${index}] refusal was flattened to text for Chat input.`)
      return {
        kind: 'text',
        text: requiredText(rawBlock.refusal, `${path}[${index}].refusal`),
      }
    }
    if (type === 'input_image') {
      return parseImageContent(rawBlock, `${path}[${index}]`, context)
    }
    if (type === 'input_file')
      return failResponsesBridge('unsupported_input_file', `${path}[${index}] file attachments are not supported by the Chat bridge.`)
    return failResponsesBridge('unsupported_input_content', `${path}[${index}].type=${type} is not supported by the Chat bridge.`)
  })
}

function parseMessageItem(
  item: RecordValue,
  path: string,
  context: TranslationContext,
): ParsedMessageItem {
  assertKnownKeys(item, MESSAGE_KEYS, path)
  const role = requiredString(item.role, `${path}.role`)
  if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'developer') {
    failResponsesBridge('unsupported_message_role', `${path}.role=${role} is not supported.`)
  }
  const status = item.status
  if (status === 'in_progress' || status === 'incomplete') {
    failResponsesBridge('invalid_function_call_history', `${path}.status=${status} is not a complete message.`)
  }
  if (status !== undefined && status !== null && status !== 'completed') {
    recordBridgeIssue(context, 'lossy_message_status', `${path}.status was omitted from Chat input.`)
  }
  if (item.id !== undefined && item.id !== null) {
    optionalString(item.id, `${path}.id`)
    recordBridgeIssue(context, 'lossy_response_item_metadata', `${path}.id was omitted from Chat input.`)
  }
  recordOutputMetadataIssue(item.annotations, context)
  recordOutputMetadataIssue(item.logprobs, context)
  const phase = item.phase
  if (phase !== undefined && phase !== null && phase !== 'commentary' && phase !== 'final_answer') {
    failResponsesBridge('unsupported_responses_field', `${path}.phase=${String(phase)} is not supported.`)
  }
  if (phase && role !== 'assistant') {
    recordBridgeIssue(context, 'lossy_message_phase', `${path}.phase is only representable on assistant Chat messages.`)
  }
  const blocks = parseContentBlocks(item.content, `${path}.content`, context)
  return {
    kind: 'message',
    turn: {
      role,
      blocks,
      ...(phase && role === 'assistant' ? { meta: { phase } } : {}),
    },
  }
}

function parseFunctionCallItem(
  item: RecordValue,
  path: string,
  context: TranslationContext,
): ParsedCallItem {
  assertKnownKeys(item, FUNCTION_CALL_KEYS, path)
  const callId = requiredString(item.call_id, `${path}.call_id`)
  const name = requiredString(item.name, `${path}.name`)
  const namespace = optionalString(item.namespace, `${path}.namespace`)
  if (item.id !== undefined && item.id !== null) {
    optionalString(item.id, `${path}.id`)
    recordBridgeIssue(context, 'lossy_response_item_metadata', `${path}.id was omitted from Chat input.`)
  }
  const argumentsText = typeof item.arguments === 'string'
    ? item.arguments
    : failResponsesBridge('invalid_function_call_history', `${path}.arguments must be a JSON string.`)
  if (item.status !== undefined && item.status !== null && item.status !== 'completed') {
    failResponsesBridge('invalid_function_call_history', `${path}.status=${String(item.status)} is unresolved.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsText)
  }
  catch {
    failResponsesBridge('invalid_function_call_history', `${path}.arguments is not valid JSON.`)
  }
  if (!isRecord(parsed)) {
    failResponsesBridge('invalid_function_call_history', `${path}.arguments must decode to a JSON object.`)
  }
  return {
    kind: 'call',
    callKind: 'function',
    callId,
    name,
    namespace,
    argumentsText,
    input: parsed,
  }
}

function parseCustomCallItem(
  item: RecordValue,
  path: string,
  context: TranslationContext,
): ParsedCallItem {
  assertKnownKeys(item, CUSTOM_CALL_KEYS, path)
  const callId = requiredString(item.call_id, `${path}.call_id`)
  const name = requiredString(item.name, `${path}.name`)
  const namespace = optionalString(item.namespace, `${path}.namespace`)
  if (item.id !== undefined && item.id !== null) {
    optionalString(item.id, `${path}.id`)
    recordBridgeIssue(context, 'lossy_response_item_metadata', `${path}.id was omitted from Chat input.`)
  }
  const input = requiredText(item.input, `${path}.input`)
  if (item.status !== undefined && item.status !== null && item.status !== 'completed') {
    failResponsesBridge('invalid_custom_tool_call', `${path}.status=${String(item.status)} is unresolved.`)
  }
  return {
    kind: 'call',
    callKind: 'custom',
    callId,
    name,
    namespace,
    argumentsText: JSON.stringify({ input }),
    input: { input },
  }
}

function parseOutputItem(
  item: RecordValue,
  path: string,
  outputKind: ToolKind,
  context: TranslationContext,
): ParsedOutputItem {
  assertKnownKeys(item, TOOL_OUTPUT_KEYS, path)
  const callId = requiredString(item.call_id, `${path}.call_id`)
  const name = item.name == null ? undefined : requiredString(item.name, `${path}.name`)
  const namespace = optionalString(item.namespace, `${path}.namespace`)
  if (item.id !== undefined && item.id !== null) {
    optionalString(item.id, `${path}.id`)
    recordBridgeIssue(context, 'lossy_response_item_metadata', `${path}.id was omitted from Chat input.`)
  }
  if (item.status !== undefined && item.status !== null && item.status !== 'completed') {
    failResponsesBridge('invalid_function_call_history', `${path}.status=${String(item.status)} is unresolved.`)
  }
  if (outputKind === 'custom') {
    const text = requiredText(item.output, `${path}.output`)
    return { kind: 'output', outputKind, callId, name, namespace, content: [{ kind: 'text', text }] }
  }
  const output = item.output
  if (output === undefined || output === null) {
    failResponsesBridge('invalid_function_call_history', `${path}.output is required.`)
  }
  return {
    kind: 'output',
    outputKind,
    callId,
    name,
    namespace,
    content: parseContentBlocks(output, `${path}.output`, context),
  }
}

function parseReasoningItem(item: RecordValue, path: string, context: TranslationContext): void {
  assertKnownKeys(item, REASONING_KEYS, path)
  if (item.encrypted_content !== undefined && item.encrypted_content !== null) {
    failResponsesBridge('unsupported_encrypted_reasoning', `${path}.encrypted_content cannot be decrypted or replayed through Chat.`)
  }
  const summary = item.summary
  if (summary !== undefined && summary !== null) {
    if (!Array.isArray(summary)) {
      failResponsesBridge('unsupported_responses_field', `${path}.summary must be an array.`)
    }
    for (const [index, value] of summary.entries()) {
      if (!isRecord(value)) {
        failResponsesBridge('unsupported_responses_field', `${path}.summary[${index}] must be an object.`)
      }
      assertKnownKeys(value, new Set(['type', 'text']), `${path}.summary[${index}]`)
      if (value.type !== 'summary_text' || typeof value.text !== 'string') {
        failResponsesBridge('unsupported_responses_field', `${path}.summary[${index}] is not a summary_text item.`)
      }
    }
  }
  recordBridgeIssue(
    context,
    'lossy_reasoning_omitted_from_prompt',
    `${path} plain reasoning history was omitted because Chat has no replayable reasoning contract.`,
  )
}

export function parseInputItems(
  payload: ResponsesPayload,
  context: TranslationContext,
): Array<ParsedInputItem> {
  if (payload.input === undefined || payload.input === null) {
    return []
  }
  if (typeof payload.input === 'string') {
    return [{
      kind: 'message',
      turn: { role: 'user', blocks: [{ kind: 'text', text: payload.input }] },
    }]
  }
  if (!Array.isArray(payload.input)) {
    failResponsesBridge('unsupported_input_content', 'input must be a string or an array.')
  }

  const result: Array<ParsedInputItem> = []
  const callIds = new Set<string>()
  for (const [index, rawItem] of payload.input.entries()) {
    if (!isRecord(rawItem)) {
      failResponsesBridge('unsupported_input_content', `input[${index}] must be an object.`)
    }
    const path = `input[${index}]`
    const type = rawItem.type
    if (type === undefined || type === null || type === 'message') {
      result.push(parseMessageItem(rawItem, path, context))
      continue
    }
    let parsed: ParsedInputItem
    switch (type) {
      case 'function_call':
        parsed = parseFunctionCallItem(rawItem, path, context)
        break
      case 'custom_tool_call':
        parsed = parseCustomCallItem(rawItem, path, context)
        break
      case 'function_call_output':
        parsed = parseOutputItem(rawItem, path, 'function', context)
        break
      case 'custom_tool_call_output':
        parsed = parseOutputItem(rawItem, path, 'custom', context)
        break
      case 'reasoning':
        parseReasoningItem(rawItem, path, context)
        continue
      case 'compaction':
        assertKnownKeys(rawItem, COMPACTION_KEYS, path)
        return failResponsesBridge('unsupported_responses_compaction', 'Compaction history cannot be replayed through Chat Completions.')
      case 'item_reference':
        return failResponsesBridge('unsupported_responses_state', 'item_reference requires server-side Responses state and is not resolvable by Chat.')
      default:
        return failResponsesBridge('unsupported_hosted_tool', `Input item type ${String(type)} cannot be represented by Chat Completions.`)
    }
    if (parsed.kind === 'call') {
      if (callIds.has(parsed.callId)) {
        failResponsesBridge('invalid_function_call_history', `Duplicate function call ID ${parsed.callId}.`)
      }
      callIds.add(parsed.callId)
    }
    result.push(parsed)
  }
  return result
}

export function addHistoricalDescriptors(
  items: Array<ParsedInputItem>,
  declared: Map<string, ToolDescriptor>,
): void {
  for (const item of items) {
    if (item.kind !== 'call') {
      continue
    }
    const key = toolKey(item.callKind, item.name, item.namespace)
    if (declared.has(key)) {
      continue
    }
    declared.set(key, {
      key,
      type: item.callKind,
      name: item.name,
      namespace: item.namespace,
      parameters: item.callKind === 'custom'
        ? {
            type: 'object',
            properties: { input: { type: 'string' } },
            required: ['input'],
          }
        : { type: 'object', properties: {} },
      current: false,
    })
  }
}

export function containsImage(items: Array<ParsedInputItem>): boolean {
  return items.some((item) => {
    if (item.kind === 'message')
      return item.turn.blocks.some(block => block.kind === 'image')
    if (item.kind === 'output')
      return item.content.some(block => block.kind === 'image')
    return false
  })
}

export function hasParallelBatch(items: Array<ParsedInputItem>): boolean {
  let consecutiveCalls = 0
  for (const item of items) {
    if (item.kind === 'call') {
      consecutiveCalls++
      if (consecutiveCalls > 1)
        return true
      continue
    }
    consecutiveCalls = 0
  }
  return false
}

export function buildTurns(
  instructions: ResponsesPayload['instructions'],
  items: Array<ParsedInputItem>,
  aliases: AliasRegistry,
  descriptors: Map<string, ToolDescriptor>,
): Array<ConversationTurn> {
  const turns: Array<ConversationTurn> = []
  if (instructions !== undefined && instructions !== null) {
    turns.push({ role: 'system', blocks: [{ kind: 'text', text: instructions }] })
  }

  const unresolved = new Map<string, ParsedCallItem>()
  const pendingCalls: Array<ParsedCallItem> = []
  const resolved = new Set<string>()
  const flushCalls = () => {
    if (pendingCalls.length === 0) {
      return
    }
    turns.push({
      role: 'assistant',
      blocks: pendingCalls.map((call): ConversationBlock => ({
        kind: 'tool_use',
        id: call.callId,
        name: aliases.aliasFor(toolKey(call.callKind, call.name, call.namespace)),
        input: call.input,
        argumentsText: call.argumentsText,
      })),
    })
    pendingCalls.length = 0
  }

  for (const item of items) {
    if (item.kind === 'message') {
      if (unresolved.size > 0) {
        failResponsesBridge('invalid_function_call_history', 'A message appeared before all parallel tool calls were resolved.')
      }
      flushCalls()
      turns.push(item.turn)
      continue
    }
    if (item.kind === 'call') {
      if (unresolved.size > 0 && pendingCalls.length === 0) {
        failResponsesBridge('invalid_function_call_history', 'A new tool call appeared before the prior parallel batch was resolved.')
      }
      const key = toolKey(item.callKind, item.name, item.namespace)
      if (!descriptors.has(key)) {
        failResponsesBridge('invalid_function_call_history', `Tool call ${item.name} has no resolvable descriptor.`)
      }
      unresolved.set(item.callId, item)
      pendingCalls.push(item)
      continue
    }

    flushCalls()
    const call = unresolved.get(item.callId)
    if (!call) {
      failResponsesBridge('invalid_function_call_history', `Tool output ${item.callId} has no matching function call.`)
    }
    if (resolved.has(item.callId)) {
      failResponsesBridge('invalid_function_call_history', `Tool output ${item.callId} was provided more than once.`)
    }
    if (call.callKind !== item.outputKind) {
      failResponsesBridge('invalid_function_call_history', `Tool output ${item.callId} does not match its call type.`)
    }
    if (item.namespace !== undefined && item.namespace !== call.namespace) {
      failResponsesBridge('unsupported_namespace', `Tool output ${item.callId} used a different namespace than its call.`)
    }
    if (item.name !== undefined && item.name !== call.name) {
      failResponsesBridge('invalid_function_call_history', `Tool output ${item.callId} used a different tool name than its call.`)
    }
    turns.push({
      // The CAPI plan builder serializes tool results from a user turn; role=tool would drop it.
      role: 'user',
      blocks: [{ kind: 'tool_result', toolUseId: item.callId, content: item.content }],
      meta: { toolCallId: item.callId },
    })
    unresolved.delete(item.callId)
    resolved.add(item.callId)
  }

  if (unresolved.size > 0) {
    failResponsesBridge('invalid_function_call_history', 'The request ended with unresolved function calls.')
  }
  flushCalls()
  return turns
}
