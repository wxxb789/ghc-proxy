export type NormalizedRole = 'system' | 'user' | 'assistant' | 'tool'

export interface NormalizedTextBlock {
  kind: 'text'
  text: string
}

export interface NormalizedImageBlock {
  kind: 'image'
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
  data: string
}

export interface NormalizedThinkingBlock {
  kind: 'thinking'
  thinking: string
  signature?: string
}

export interface NormalizedRedactedThinkingBlock {
  kind: 'redacted_thinking'
  data: string
}

export interface NormalizedToolUseBlock {
  kind: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}

export interface NormalizedToolResultBlock {
  kind: 'tool_result'
  toolUseId: string
  content: Array<NormalizedTextBlock | NormalizedImageBlock>
  isError?: boolean
  /** A `tool_reference` inside the result was flattened to text. */
  flattenedToolReferences?: boolean
}

export type NormalizedBlock
  = | NormalizedTextBlock
    | NormalizedImageBlock
    | NormalizedThinkingBlock
    | NormalizedRedactedThinkingBlock
    | NormalizedToolUseBlock
    | NormalizedToolResultBlock

export interface NormalizedTurn {
  role: NormalizedRole
  blocks: Array<NormalizedBlock>
  /**
   * Set when a `tool_removal` block was flattened to text for a carrier that
   * cannot withdraw the tool. The tool stays declared in the translated
   * request, so the issue recorder reports the semantic loss.
   */
  flattenedToolRemovals?: boolean
}

export interface NormalizedOpenAIResponse {
  id: string
  model: string
  turn: NormalizedTurn
  finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: {
      cached_tokens?: number
    }
  }
}
