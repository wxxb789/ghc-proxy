import type {
  CapiChatCompletionResponse,
  CapiExecutionPlan,
  CapiRequestContext,
} from '~/core/capi'
import type { ConversationRequest } from '~/core/conversation'
import type { TranslationIssue } from '~/core/translation/issue'
import type { TranslationPolicy } from '~/core/translation/policy'
import type {
  AnthropicCountTokensPayload,
  AnthropicMessagesPayload,
  AnthropicResponse,
} from '~/types/anthropic'

import { buildCapiExecutionPlan, inferModelFamily } from '~/core/capi'
import { TranslationFailure } from '~/core/translation/issue'
import { defaultTranslationPolicy, TranslationContext } from '~/core/translation/policy'
import { normalizeAnthropicToConversation } from '~/slices/messages/translators/anthropic-normalizer'
import { AnthropicStreamTranslator } from '~/slices/messages/translators/anthropic-stream-transducer'
import { mapOpenAIResponseToAnthropic } from '~/slices/messages/translators/openai-anthropic-mapper'
import { normalizeOpenAIResponse } from '~/slices/messages/translators/openai-normalizer'
import { isAnthropicBuiltinTool } from '~/types/anthropic'

export interface ModelCapabilities {
  supportsThinkingBudget: boolean
}

export interface AnthropicOpenAIMapperOptions {
  resolveModel: (model: string) => string
  getModelCapabilities: (model: string) => ModelCapabilities
}

export interface AnthropicMessagesAdapterOptions {
  modelResolver?: AnthropicOpenAIMapperOptions['resolveModel']
  getModelCapabilities?: AnthropicOpenAIMapperOptions['getModelCapabilities']
  policy?: TranslationPolicy
}

function recordAnthropicConversationIssues(
  conversation: ConversationRequest,
  flattenedToolRemovals: number,
  flattenedToolReferences: number,
  context: TranslationContext,
) {
  for (const turn of conversation.turns) {
    if (turn.role === 'user') {
      for (const block of turn.blocks) {
        if (block.kind === 'tool_result' && block.isError) {
          context.record({
            kind: 'lossy_tool_result_error_flag_dropped',
            severity: 'warning',
            message: 'tool_result.is_error is not representable in upstream tool messages and was dropped.',
          })
        }
      }
      continue
    }

    if (turn.role !== 'assistant')
      continue

    let sawToolUse = false
    let sawTextOrThinkingAfterTool = false
    let sawThinking = false

    for (const block of turn.blocks) {
      if (block.kind === 'thinking' || block.kind === 'redacted_thinking') {
        sawThinking = true
        if (sawToolUse)
          sawTextOrThinkingAfterTool = true
      }
      else if (block.kind === 'text') {
        if (sawToolUse)
          sawTextOrThinkingAfterTool = true
      }
      else if (block.kind === 'tool_use') {
        sawToolUse = true
      }
    }

    if (sawThinking) {
      context.record({
        kind: 'lossy_thinking_omitted_from_prompt',
        severity: 'warning',
        message: 'Anthropic thinking blocks were preserved internally but omitted from the upstream prompt.',
      })
    }

    if (sawTextOrThinkingAfterTool) {
      context.record({
        kind: 'lossy_interleaving_flattened',
        severity: 'warning',
        message: 'Assistant text/tool_use interleaving was flattened to upstream content + tool_calls.',
      })
    }
  }

  if (flattenedToolRemovals > 0) {
    context.record({
      kind: 'lossy_system_tool_removal_flattened',
      severity: 'warning',
      message: 'A mid-conversation tool removal was flattened to text; the removed tool stays declared in the translated request.',
    })
  }

  if (flattenedToolReferences > 0) {
    context.record({
      kind: 'lossy_tool_reference_flattened',
      severity: 'warning',
      message: 'A tool_reference block was flattened to text; the translated request still declares the referenced tool.',
    })
  }
}

function normalizeAnthropicConversation(
  payload: AnthropicMessagesPayload | AnthropicCountTokensPayload,
  policy: TranslationPolicy,
): { conversation: ConversationRequest, issues: Array<TranslationIssue> } {
  const context = new TranslationContext(policy)
  if (payload.service_tier !== undefined) {
    throw new TranslationFailure(
      'Anthropic service_tier cannot be translated to Chat Completions.',
      {
        status: 400,
        kind: 'unsupported_service_tier',
      },
    )
  }

  const builtinTool = payload.tools?.find(isAnthropicBuiltinTool)
  if (builtinTool) {
    throw new TranslationFailure(
      `Anthropic built-in/toolset "${builtinTool.type ?? builtinTool.name ?? 'unknown'}" cannot be translated to Chat Completions.`,
      {
        status: 400,
        kind: 'unsupported_server_tool',
      },
    )
  }

  const { conversation, flattenedToolRemovals, flattenedToolReferences } = normalizeAnthropicToConversation(payload)
  recordAnthropicConversationIssues(conversation, flattenedToolRemovals, flattenedToolReferences, context)

  return {
    conversation,
    issues: context.getIssues(),
  }
}

export class AnthropicMessagesAdapter {
  private readonly options: Required<AnthropicMessagesAdapterOptions>
  private lastIssues: Array<TranslationIssue> = []

  constructor(options: AnthropicMessagesAdapterOptions = {}) {
    this.options = {
      modelResolver: options.modelResolver ?? (model => model),
      getModelCapabilities:
        options.getModelCapabilities
        ?? ((model: string) => ({
          supportsThinkingBudget: inferModelFamily(model) === 'claude',
        })),
      policy: options.policy ?? defaultTranslationPolicy,
    }
  }

  toConversation(
    payload: AnthropicMessagesPayload | AnthropicCountTokensPayload,
  ): ConversationRequest {
    const { conversation, issues } = normalizeAnthropicConversation(payload, this.options.policy)
    this.lastIssues = issues
    return conversation
  }

  toCapiPlan(
    payload: AnthropicMessagesPayload | AnthropicCountTokensPayload,
    options?: { requestContext?: Partial<CapiRequestContext> },
  ): CapiExecutionPlan {
    const { conversation, issues } = normalizeAnthropicConversation(
      payload,
      this.options.policy,
    )
    this.lastIssues = issues
    return buildCapiExecutionPlan(conversation, {
      resolveModel: this.options.modelResolver,
      requestContext: options?.requestContext,
      supportsThinkingBudget: resolvedModel =>
        this.options.getModelCapabilities(resolvedModel).supportsThinkingBudget,
    })
  }

  toTokenCountPayload(
    payload: AnthropicMessagesPayload | AnthropicCountTokensPayload,
  ) {
    return this.toCapiPlan(payload).tokenCountPayload
  }

  fromCapiResponse(response: CapiChatCompletionResponse): AnthropicResponse {
    const context = new TranslationContext(this.options.policy)
    const normalized = normalizeOpenAIResponse(response, context)
    const result = mapOpenAIResponseToAnthropic(normalized)
    this.lastIssues = context.getIssues()
    return result
  }

  createStreamSerializer() {
    return new AnthropicStreamTranslator()
  }

  getLastIssues(): Array<TranslationIssue> {
    return [...this.lastIssues]
  }
}
