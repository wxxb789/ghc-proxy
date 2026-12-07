import type {
  NormalizedAnthropicRequest,
  NormalizedBlock,
  NormalizedImageBlock,
  NormalizedTextBlock,
  NormalizedTurn,
} from './ir'

import type {
  AnthropicCountTokensPayload,
  AnthropicDocumentBlock,
  AnthropicMessage,
  AnthropicMessagesPayload,
  AnthropicSearchResultBlock,
  AnthropicServerToolResultBlock,
  AnthropicToolResultContentBlock,
} from './types'

import { formatDocumentBlock } from '~/translator/anthropic/document'
import { formatSearchResultBlock } from '~/translator/anthropic/search-result'
import { systemContentBlockText } from '~/translator/anthropic/tool-change'
import { formatToolReferenceBlock } from '~/translator/anthropic/tool-reference'
import { isAnthropicBuiltinTool } from '~/translator/anthropic/types'
import { assertNever } from '~/util/assert-never'

function textBlock(text: string): NormalizedTextBlock {
  return { kind: 'text', text }
}

function imageBlock(
  mediaType: NormalizedImageBlock['mediaType'],
  data: string,
): NormalizedImageBlock {
  return { kind: 'image', mediaType, data }
}

function normalizeSystemBlocks(
  system: AnthropicMessagesPayload['system'],
): Array<NormalizedTurn> {
  if (!system) {
    return []
  }

  if (typeof system === 'string') {
    return [{ role: 'system', blocks: [textBlock(system)] }]
  }

  return [{
    role: 'system',
    blocks: system.map(block => textBlock(block.text)),
  }]
}

function normalizeToolResultContentValue(
  content: string | Array<AnthropicToolResultContentBlock>,
): {
  content: Array<NormalizedTextBlock | NormalizedImageBlock>
  flattenedToolReferences: boolean
} {
  if (typeof content === 'string') {
    return { content: [textBlock(content)], flattenedToolReferences: false }
  }

  let flattenedToolReferences = false
  const normalized = content.map((contentBlock) => {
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
): Array<NormalizedTextBlock> {
  return [textBlock(typeof block.content === 'string' ? block.content : (JSON.stringify(block.content) ?? ''))]
}

function describeDocumentBlock(block: AnthropicDocumentBlock): string {
  const sourceType = typeof block.source.type === 'string'
    ? block.source.type
    : 'unknown'
  return `[document attachment omitted: ${sourceType}]`
}

function normalizeSearchResultBlock(block: AnthropicSearchResultBlock): NormalizedTextBlock {
  return textBlock(formatSearchResultBlock(block))
}

function normalizeMessage(message: AnthropicMessage): NormalizedTurn {
  let flattenedToolRemovals = false

  if (typeof message.content === 'string') {
    return {
      role: message.role,
      blocks: [textBlock(message.content)],
    }
  }

  const blocks = message.content.map((block): NormalizedBlock | undefined => {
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
          thinking: block.thinking,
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
        }
      case 'tool_result':
      case 'mcp_tool_result': {
        const normalized = normalizeToolResultContentValue(block.content)
        return {
          kind: 'tool_result',
          toolUseId: block.tool_use_id,
          content: normalized.content,
          isError: block.is_error,
          ...(normalized.flattenedToolReferences ? { flattenedToolReferences: true } : {}),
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
        if (block.type === 'tool_removal' && message.role === 'system') {
          flattenedToolRemovals = true
        }
        const text = systemContentBlockText(block)
        return text === undefined ? undefined : textBlock(text)
      }
      default:
        return assertNever(block)
    }
  }).filter((block): block is NormalizedBlock => block !== undefined)

  return {
    role: message.role,
    blocks,
    ...(flattenedToolRemovals ? { flattenedToolRemovals: true } : {}),
  }
}

function normalizeToolChoice(
  toolChoice: AnthropicMessagesPayload['tool_choice'],
): NormalizedAnthropicRequest['toolChoice'] {
  if (!toolChoice) {
    return undefined
  }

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
): NormalizedAnthropicRequest['thinking'] {
  if (!thinking) {
    return undefined
  }

  switch (thinking.type) {
    case 'disabled':
      return { type: 'disabled' }
    case 'adaptive':
      return { type: 'adaptive' }
    case 'enabled':
      return { type: 'enabled', budgetTokens: thinking.budget_tokens }
  }
}

export function normalizeAnthropicRequest(
  payload: AnthropicMessagesPayload | AnthropicCountTokensPayload,
): NormalizedAnthropicRequest {
  return {
    model: payload.model,
    turns: [
      ...normalizeSystemBlocks(payload.system),
      // A system message whose only blocks were dropped (for example a
      // `tool_addition` this carrier cannot represent) has nothing left to say.
      ...payload.messages
        .map(normalizeMessage)
        .filter(turn => turn.role !== 'system' || turn.blocks.length > 0),
    ],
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
    serviceTier: payload.service_tier,
  }
}
