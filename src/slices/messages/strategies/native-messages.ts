import type { ExecutionStrategy } from '~/lib/execution-strategy'
import type { MessagesCallOptions, RouteTarget, StreamableResult } from '~/targets'
import type {
  AnthropicAssistantContentBlock,
  AnthropicMessagesPayload,
  AnthropicToolResultContentBlock,
  AnthropicUserContentBlock,
} from '~/types/anthropic'

import { formatDocumentBlock } from '~/slices/messages/translators/document'
import { formatSearchResultBlock } from '~/slices/messages/translators/search-result'
import { formatToolReferenceBlock } from '~/slices/messages/translators/tool-reference'
import { requireOp } from '~/targets'
import { assertNever } from '~/util/assert-never'
import { isAsyncIterable } from '~/util/async-iterable'

interface MessagesStreamChunk {
  event?: string
  data?: string
}

type NativeMessagesResult = StreamableResult<unknown>

type RuntimeAnthropicMessagesPayload = AnthropicMessagesPayload & {
  citations?: unknown
}

export function sanitizeNativeMessagesPayloadForCopilot(
  payload: AnthropicMessagesPayload,
): AnthropicMessagesPayload {
  const { citations: _citations, ...rest } = payload as RuntimeAnthropicMessagesPayload

  return {
    ...rest,
    messages: rest.messages.map((message) => {
      if (typeof message.content === 'string') {
        return message
      }

      if (message.role === 'user') {
        return {
          ...message,
          content: message.content.map(sanitizeUserContentBlock),
        }
      }

      if (message.role === 'system') {
        return message
      }

      return {
        ...message,
        content: message.content.map(sanitizeAssistantContentBlock),
      }
    }),
  }
}

function sanitizeUserContentBlock(block: AnthropicUserContentBlock): AnthropicUserContentBlock {
  return sanitizeToolResultContentBlock(block)
}

function sanitizeAssistantContentBlock(block: AnthropicAssistantContentBlock): AnthropicAssistantContentBlock {
  return sanitizeToolResultContentBlock(block)
}

function sanitizeToolResultContentBlock<T extends AnthropicUserContentBlock | AnthropicAssistantContentBlock>(block: T): T {
  if (
    (block.type === 'tool_result' || block.type === 'mcp_tool_result')
    && Array.isArray(block.content)
    && hasMixedSearchResultContent(block.content)
  ) {
    return {
      ...block,
      content: [{ type: 'text', text: stringifyToolResultContent(block.content) }],
    } as T
  }

  return block
}

function hasMixedSearchResultContent(content: Array<AnthropicToolResultContentBlock>): boolean {
  const hasSearchResult = content.some(block => block.type === 'search_result')
  return hasSearchResult && content.some(block => block.type !== 'search_result')
}

function stringifyToolResultContent(content: Array<AnthropicToolResultContentBlock>): string {
  return content.map((block) => {
    switch (block.type) {
      case 'text':
        return block.text
      case 'image':
        return `[image omitted: ${block.source.media_type}]`
      case 'search_result':
        return formatSearchResultBlock(block)
      case 'document':
        return formatDocumentBlock(block)
      case 'tool_reference':
        return formatToolReferenceBlock(block)
    }
    return assertNever(block)
  }).filter(Boolean).join('\n\n')
}

export function createNativeMessagesStrategy(
  routeTarget: RouteTarget,
  payload: AnthropicMessagesPayload,
  options: MessagesCallOptions & Required<Pick<MessagesCallOptions, 'signal' | 'requestContext'>>,
): ExecutionStrategy<NativeMessagesResult, MessagesStreamChunk> {
  const sanitizedPayload = sanitizeNativeMessagesPayloadForCopilot(payload)

  return {
    execute() {
      return requireOp(routeTarget, 'messages')(sanitizedPayload, options)
    },

    isStream(result): result is NativeMessagesResult & AsyncIterable<MessagesStreamChunk> {
      return isAsyncIterable(result)
    },

    translateResult(result) {
      return result
    },

    translateStreamChunk(chunk) {
      return {
        ...(chunk.event ? { event: chunk.event } : {}),
        data: chunk.data ?? '',
      }
    },
  }
}
