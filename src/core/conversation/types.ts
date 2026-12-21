import type { ReasoningEffort } from '~/types'

export type ConversationRole
  = | 'system'
    | 'developer'
    | 'user'
    | 'assistant'
    | 'tool'

export interface ConversationTextBlock {
  kind: 'text'
  text: string
}

export interface ConversationImageBlock {
  kind: 'image'
  url: string
  detail?: 'low' | 'high' | 'auto'
}

export interface ConversationThinkingBlock {
  kind: 'thinking'
  text: string
  signature?: string
}

export interface ConversationRedactedThinkingBlock {
  kind: 'redacted_thinking'
  data: string
}

export interface ConversationToolUseBlock {
  kind: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
  argumentsText: string
}

export interface ConversationToolResultBlock {
  kind: 'tool_result'
  toolUseId: string
  content: Array<ConversationTextBlock | ConversationImageBlock>
  isError?: boolean
}

export type ConversationBlock
  = | ConversationTextBlock
    | ConversationImageBlock
    | ConversationThinkingBlock
    | ConversationRedactedThinkingBlock
    | ConversationToolUseBlock
    | ConversationToolResultBlock

export interface ConversationTurnMeta {
  toolCallId?: string
  reasoningOpaque?: string
  encryptedContent?: string | null
  phase?: string
  copilotAnnotations?: unknown
}

export interface ConversationTurn {
  role: ConversationRole
  blocks: Array<ConversationBlock>
  meta?: ConversationTurnMeta
}

export interface ConversationTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  strict?: boolean
}

export type ConversationToolChoice
  = | { type: 'none' | 'auto' | 'required' }
    | { type: 'tool', name: string }

export type ConversationThinkingConfig
  = | { type: 'disabled' }
    | { type: 'adaptive' }
    | { type: 'enabled', budgetTokens: number }

export interface ConversationResponseFormatJsonSchema {
  type: 'json_schema'
  json_schema: {
    name: string
    schema: Record<string, unknown>
    description?: string
    strict?: boolean
  }
}

export type ConversationResponseFormat
  = | { type: 'json_object' }
    | ConversationResponseFormatJsonSchema

/**
 * Caller-supplied completion parameters preserved across the adapter pipeline.
 * Values reaching this layer must already satisfy the ingress request schema.
 * These are forwarded to the upstream CAPI by default. If a field is known to
 * cause provider-specific errors, filter it in the plan-builder's outbound phase.
 */
export interface CompletionOptions {
  n?: number
  frequencyPenalty?: number
  presencePenalty?: number
  logitBias?: Record<string, number>
  logprobs?: boolean
  responseFormat?: ConversationResponseFormat
  parallelToolCalls?: boolean
  seed?: number
  /** Explicit reasoning effort. Overrides value inferred from thinking.budgetTokens. */
  reasoningEffort?: ReasoningEffort
}

export interface ConversationRequest {
  model: string
  turns: Array<ConversationTurn>
  maxTokens?: number
  stopSequences?: Array<string>
  stream?: boolean
  temperature?: number | null
  topP?: number | null
  topK?: number | null
  userId?: string
  tools?: Array<ConversationTool>
  toolChoice?: ConversationToolChoice
  thinking?: ConversationThinkingConfig
  /**
   * An effort level the caller named explicitly, independent of any thinking
   * budget. Takes precedence over the level inferred from `thinking`.
   */
  outputEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  completionOptions?: CompletionOptions
}
