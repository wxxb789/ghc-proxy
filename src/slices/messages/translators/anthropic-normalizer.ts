import type {
  ConversationBlock,
  ConversationImageBlock,
  ConversationRequest,
  ConversationTextBlock,
  ConversationTurn,
} from '~/core/conversation'
import type {
  AnthropicCountTokensPayload,
  AnthropicDocumentBlock,
  AnthropicMessage,
  AnthropicMessagesPayload,
  AnthropicSearchResultBlock,
  AnthropicServerToolResultBlock,
  AnthropicToolResultContentBlock,
} from '~/types/anthropic'

import { formatDocumentBlock } from '~/slices/messages/translators/document'
import { formatSearchResultBlock } from '~/slices/messages/translators/search-result'
import { systemContentBlockText } from '~/slices/messages/translators/tool-change'
import { formatToolReferenceBlock } from '~/slices/messages/translators/tool-reference'
import { isAnthropicBuiltinTool } from '~/types/anthropic'
import { assertNever } from '~/util/assert-never'

export interface AnthropicConversationNormalization {
  conversation: ConversationRequest
  flattenedToolRemovals: number
  flattenedToolReferences: number
}

function textBlock(text: string): ConversationTextBlock {
  return { kind: 'text', text }
}

function imageBlock(mediaType: string, data: string): ConversationImageBlock {
  return { kind: 'image', url: `data:${mediaType};base64,${data}` }
}

function normalizeSystemBlocks(
  system: AnthropicMessagesPayload['system'],
): Array<ConversationTurn> {
  if (!system)
    return []
  if (typeof system === 'string')
    return [{ role: 'system', blocks: [textBlock(system)] }]
  return [{
    role: 'system',
    blocks: system.map(block => textBlock(block.text)),
  }]
}

function normalizeToolResultContentValue(
  content: string | Array<AnthropicToolResultContentBlock>,
): {
  content: Array<ConversationTextBlock | ConversationImageBlock>
  flattenedToolReferences: boolean
} {
  if (typeof content === 'string')
    return { content: [textBlock(content)], flattenedToolReferences: false }

  let flattenedToolReferences = false
  const normalized = content.map((contentBlock): ConversationTextBlock | ConversationImageBlock => {
    switch (contentBlock.type) {
      case 'text':
        return textBlock(contentBlock.text)
      case 'image':
        return imageBlock(contentBlock.source.media_type, contentBlock.source.data)
      case 'search_result':
        return textBlock(formatSearchResultBlock(contentBlock))
      case 'document':
        return textBlock(formatDocumentBlock(contentBlock))
      case 'tool_reference':
        flattenedToolReferences = true
        return textBlock(formatToolReferenceBlock(contentBlock))
      default:
        return assertNever(contentBlock)
    }
  })
  return { content: normalized, flattenedToolReferences }
}

function normalizeServerToolResultContent(
  block: AnthropicServerToolResultBlock,
): Array<ConversationTextBlock> {
  return [textBlock(typeof block.content === 'string' ? block.content : (JSON.stringify(block.content) ?? ''))]
}

function describeDocumentBlock(block: AnthropicDocumentBlock): string {
  const sourceType = typeof block.source.type === 'string'
    ? block.source.type
    : 'unknown'
  return `[document attachment omitted: ${sourceType}]`
}

function normalizeSearchResultBlock(block: AnthropicSearchResultBlock): ConversationTextBlock {
  return textBlock(formatSearchResultBlock(block))
}

function normalizeMessage(
  message: AnthropicMessage,
  counters: { flattenedToolRemovals: number, flattenedToolReferences: number },
): ConversationTurn {
  if (typeof message.content === 'string') {
    return {
      role: message.role,
      blocks: [textBlock(message.content)],
    }
  }

  let sawToolRemoval = false
  const blocks = message.content.map((block): ConversationBlock | undefined => {
    switch (block.type) {
      case 'text':
        return textBlock(block.text)
      case 'image':
        return imageBlock(block.source.media_type, block.source.data)
      case 'search_result':
        return normalizeSearchResultBlock(block)
      case 'thinking':
        return {
          kind: 'thinking',
          text: block.thinking,
          signature: block.signature,
        }
      case 'redacted_thinking':
        return {
          kind: 'redacted_thinking',
          data: block.data,
        }
      case 'tool_use':
      case 'server_tool_use':
      case 'mcp_tool_use':
        return {
          kind: 'tool_use',
          id: block.id,
          name: block.name,
          input: block.input,
          argumentsText: JSON.stringify(block.input),
        }
      case 'tool_result':
      case 'mcp_tool_result': {
        const normalized = normalizeToolResultContentValue(block.content)
        if (normalized.flattenedToolReferences)
          counters.flattenedToolReferences++
        return {
          kind: 'tool_result',
          toolUseId: block.tool_use_id,
          content: normalized.content,
          isError: block.is_error,
        }
      }
      case 'server_tool_result':
      case 'advisor_tool_result':
      case 'web_search_tool_result':
      case 'web_fetch_tool_result':
      case 'code_execution_tool_result':
      case 'bash_code_execution_tool_result':
      case 'text_editor_code_execution_tool_result':
      case 'tool_search_tool_result':
        return {
          kind: 'tool_result',
          toolUseId: block.tool_use_id,
          content: normalizeServerToolResultContent(block),
          isError: block.is_error,
        }
      case 'document':
        return textBlock(describeDocumentBlock(block))
      case 'tool_addition':
      case 'tool_removal': {
        if (block.type === 'tool_removal' && message.role === 'system')
          sawToolRemoval = true
        const text = systemContentBlockText(block)
        return text === undefined ? undefined : textBlock(text)
      }
      default:
        return assertNever(block)
    }
  }).filter((block): block is ConversationBlock => block !== undefined)

  if (sawToolRemoval)
    counters.flattenedToolRemovals++

  return {
    role: message.role,
    blocks,
  }
}

function normalizeToolChoice(
  toolChoice: AnthropicMessagesPayload['tool_choice'],
): ConversationRequest['toolChoice'] {
  if (!toolChoice)
    return undefined
  switch (toolChoice.type) {
    case 'none':
      return { type: 'none' }
    case 'auto':
      return { type: 'auto' }
    case 'any':
      return { type: 'required' }
    case 'tool':
      return toolChoice.name
        ? { type: 'tool', name: toolChoice.name }
        : undefined
  }
}

function normalizeThinking(
  thinking: AnthropicMessagesPayload['thinking'],
): ConversationRequest['thinking'] {
  if (!thinking)
    return undefined
  switch (thinking.type) {
    case 'disabled':
      return { type: 'disabled' }
    case 'adaptive':
      return { type: 'adaptive' }
    case 'enabled':
      return { type: 'enabled', budgetTokens: thinking.budget_tokens }
  }
}

export function normalizeAnthropicToConversation(
  payload: AnthropicMessagesPayload | AnthropicCountTokensPayload,
): AnthropicConversationNormalization {
  const counters = { flattenedToolRemovals: 0, flattenedToolReferences: 0 }
  const turns = [
    ...normalizeSystemBlocks(payload.system),
    // A system message whose only blocks were dropped (for example a
    // `tool_addition` this carrier cannot represent) has nothing left to say.
    ...payload.messages
      .map(message => normalizeMessage(message, counters))
      .filter(turn => turn.role !== 'system' || turn.blocks.length > 0),
  ]

  return {
    conversation: {
      model: payload.model,
      turns,
      maxTokens: payload.max_tokens,
      stopSequences: payload.stop_sequences,
      stream: payload.stream,
      temperature: payload.temperature,
      topP: payload.top_p,
      topK: payload.top_k,
      userId: payload.metadata?.user_id,
      tools: payload.tools?.flatMap(tool =>
        !isAnthropicBuiltinTool(tool)
        && tool.name !== undefined
        && tool.input_schema !== undefined
          ? [{
              name: tool.name,
              description: tool.description,
              inputSchema: tool.input_schema,
            }]
          : []),
      toolChoice: normalizeToolChoice(payload.tool_choice),
      thinking: normalizeThinking(payload.thinking),
      outputEffort: payload.output_config?.effort ?? undefined,
    },
    ...counters,
  }
}
