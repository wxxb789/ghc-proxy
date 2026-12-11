import type {
  ResponsesChatOutputOptions,
  ResponsesChatTool,
  ResponsesChatToolMap,
} from './chat-bridge-types'
import type {
  MessagePartState,
  MessageState,
  OutputState,
  RecordValue,
  ToolCallState,
  ToolValidation,
} from './chat-to-responses-protocol'
import type { SSEOutput } from '~/lib/execution-strategy'
import type {
  ResponseCustomToolCallInputDoneEvent,
  ResponseIncompleteDetails,
  ResponseMessagePhase,
  ResponsesPayload,
  ResponsesResult,
  ResponseUsage,
} from '~/types'

import { TranslationFailure } from '~/translator/anthropic/translation-issue'
import { isRecord } from '~/util/record'
import {
  buildMessageItem,
  buildOutputItems,
  buildResponsesResult,
  buildTextBlock,
  buildToolItem,
  invalidUpstream,
  makeResponseId,
  mapFinishStatus,
  parseUpstreamUsage,
  readFiniteNumber,
  readOptionalString,
  readUpstreamError,
  safeErrorMessage,
  validateToolCalls,
} from './chat-to-responses-protocol'

const MAX_OUTPUT_CHARS = 2_000_000
const OUTPUT_CHARS_PER_TOKEN = 16
const MIN_OUTPUT_CHARS = 16_384
const MAX_TOOL_CALLS = 1024
const REASONING_FIELDS = ['reasoning_text', 'reasoning_content', 'reasoning_opaque', 'encrypted_content']

export function translateChatToResponses(
  result: unknown,
  payload: ResponsesPayload,
  toolMap: ResponsesChatToolMap,
  options?: ResponsesChatOutputOptions,
): ResponsesResult {
  const translator = new ChatToResponsesStreamTranslator(payload, toolMap, options)
  translator.onChunk(result)
  translator.onDone()

  const response = translator.terminalResponse
  if (!response) {
    throw invalidUpstream('Upstream Chat Completions response did not produce a terminal Responses result.')
  }
  if (response.status === 'failed') {
    throw translator.translationFailure
      ?? invalidUpstream(response.error?.message ?? 'Upstream Chat Completions response failed.')
  }
  return response
}

export class ChatToResponsesStreamTranslator {
  private readonly payload: ResponsesPayload
  private readonly toolMap: ResponsesChatToolMap
  private readonly options: ResponsesChatOutputOptions
  private readonly maxOutputChars: number
  private outputChars = 0
  private readonly responseId = makeResponseId('resp')
  private readonly outputStates: Array<OutputState> = []
  private readonly toolCalls = new Map<number, ToolCallState>()
  private readonly toolCallIds = new Map<string, number>()
  private model: string
  private responseCreatedAt = Math.floor(Date.now() / 1000)
  private responseCreated = false
  private nextSequenceNumber = 0
  private nextOutputIndex = 0
  private choiceIndex: number | undefined
  private finishReason: string | undefined
  private usage: ResponseUsage | null = null
  private messagePhase: ResponseMessagePhase | undefined
  private messageState: MessageState | undefined
  private streamMode: boolean | undefined
  private reasoningOmissionReported = false
  private terminalResponseValue: ResponsesResult | null = null
  private terminalCallbackCalled = false
  private eofCallbackCalled = false
  private translationFailureValue: TranslationFailure | null = null

  constructor(
    payload: ResponsesPayload,
    toolMap: ResponsesChatToolMap,
    options?: ResponsesChatOutputOptions,
  ) {
    this.payload = payload
    this.toolMap = toolMap
    this.options = options ?? {}
    this.model = payload.model
    const outputTokens = this.options.maxOutputTokens ?? payload.max_output_tokens
    this.maxOutputChars = outputTokens != null && Number.isFinite(outputTokens)
      ? Math.min(MAX_OUTPUT_CHARS, Math.max(MIN_OUTPUT_CHARS, outputTokens * OUTPUT_CHARS_PER_TOKEN))
      : MAX_OUTPUT_CHARS
  }

  get isDone(): boolean {
    return this.terminalResponseValue !== null
  }

  get terminalResponse(): ResponsesResult | null {
    return this.terminalResponseValue
  }

  get translationFailure(): TranslationFailure | null {
    return this.translationFailureValue
  }

  onChunk(chunk: unknown): SSEOutput[] {
    if (this.isDone)
      return []

    const events: Array<SSEOutput> = []
    try {
      this.handleChunk(chunk, events)
      return events
    }
    catch (error) {
      return events.concat(this.fail(error))
    }
  }

  onDone(): SSEOutput[] {
    if (this.isDone)
      return []

    if (!this.finishReason) {
      if (this.streamMode !== false && !this.eofCallbackCalled) {
        this.eofCallbackCalled = true
        this.options.onStreamEndWithoutTerminal?.()
      }
      return this.fail(invalidUpstream(
        'Upstream Chat Completions stream ended before a finish reason was observed.',
        'upstream_stream_eof',
      ))
    }

    const status = mapFinishStatus(this.finishReason)
    if (status.kind === 'failed') {
      return this.fail(invalidUpstream(
        status.message ?? 'Upstream Chat Completions response failed.',
        status.errorKind ?? 'upstream_chat_error',
      ))
    }

    return this.finish(status.kind, status.incompleteDetails, undefined)
  }

  onError(error: unknown): SSEOutput[] {
    return this.fail(invalidUpstream(safeErrorMessage(error), 'upstream_chat_error'))
  }

  private handleChunk(chunk: unknown, events: Array<SSEOutput>): void {
    if (!isRecord(chunk))
      throw invalidUpstream('Upstream Chat Completions chunk is not an object.')

    const upstreamError = readUpstreamError(chunk)
    if (upstreamError)
      throw invalidUpstream(upstreamError, 'upstream_chat_error')

    const choices = chunk.choices
    if (!Array.isArray(choices))
      throw invalidUpstream('Upstream Chat Completions response has no choices array.', 'missing_upstream_choices')
    if (choices.length > 1)
      throw invalidUpstream('Upstream Chat Completions response contained multiple choices.', 'multiple_upstream_choices')

    this.updateEnvelope(chunk)
    const parsedUsage = parseUpstreamUsage(chunk.usage)
    if (parsedUsage)
      this.usage = parsedUsage

    if (choices.length === 0)
      return

    const choice = choices[0]
    if (!isRecord(choice))
      throw invalidUpstream('Upstream Chat Completions choice is invalid.', 'invalid_upstream_choice')

    const hasMessage = Object.hasOwn(choice, 'message')
    const hasDelta = Object.hasOwn(choice, 'delta')
    if (!hasMessage && !hasDelta)
      throw invalidUpstream('Upstream Chat Completions choice has neither message nor delta.', 'invalid_upstream_choice')
    if (hasMessage && hasDelta)
      throw invalidUpstream('Upstream Chat Completions choice contains conflicting message and delta fields.', 'conflicting_upstream_choice')

    const isNonStreaming = hasMessage
    if (this.streamMode === undefined)
      this.streamMode = !isNonStreaming
    else if (!this.streamMode || this.streamMode === isNonStreaming)
      throw invalidUpstream('Upstream Chat Completions changed response mode mid-stream.', 'conflicting_upstream_mode')

    this.updateChoiceIndex(choice)
    this.ensureResponseCreated(events)

    const finishReason = this.readFinishReason(choice, isNonStreaming)
    const payloadRecord = isNonStreaming ? choice.message : choice.delta
    if (!isRecord(payloadRecord)) {
      throw invalidUpstream(
        isNonStreaming ? 'Upstream Chat Completions message is invalid.' : 'Upstream Chat Completions delta is invalid.',
        isNonStreaming ? 'invalid_upstream_message' : 'invalid_upstream_delta',
      )
    }
    this.processMessage(payloadRecord, events, !isNonStreaming)

    if (finishReason)
      this.setFinishReason(finishReason)
  }

  private updateEnvelope(chunk: RecordValue): void {
    const created = readFiniteNumber(chunk, 'created')
    if (created !== undefined && this.responseCreated === false)
      this.responseCreatedAt = created

    const model = readOptionalString(chunk, 'model')
    if (model && this.responseCreated && model !== this.model) {
      throw invalidUpstream('Upstream Chat Completions changed model mid-stream.', 'conflicting_upstream_model')
    }
    if (model && !this.responseCreated)
      this.model = model
  }

  private updateChoiceIndex(choice: RecordValue): void {
    const index = choice.index
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0)
      throw invalidUpstream('Upstream Chat Completions choice index is invalid.', 'unknown_upstream_choice')
    if (index !== 0)
      throw invalidUpstream('Upstream Chat Completions returned an unknown choice index.', 'unknown_upstream_choice')
    if (this.choiceIndex !== undefined && this.choiceIndex !== index)
      throw invalidUpstream('Upstream Chat Completions changed choice index mid-stream.', 'conflicting_upstream_choice')
    this.choiceIndex = index
  }

  private readFinishReason(choice: RecordValue, isNonStreaming: boolean): string | undefined {
    if (!Object.hasOwn(choice, 'finish_reason')) {
      if (isNonStreaming)
        throw invalidUpstream('Upstream Chat Completions response omitted finish_reason.', 'missing_finish_reason')
      return undefined
    }

    const value = choice.finish_reason
    if (value === null || value === undefined) {
      if (isNonStreaming)
        throw invalidUpstream('Upstream Chat Completions response omitted finish_reason.', 'missing_finish_reason')
      return undefined
    }
    if (typeof value !== 'string' || value.length === 0)
      throw invalidUpstream('Upstream Chat Completions finish_reason is invalid.', 'invalid_finish_reason')
    return value
  }

  private setFinishReason(reason: string): void {
    if (this.finishReason && this.finishReason !== reason)
      throw invalidUpstream('Upstream Chat Completions returned conflicting finish reasons.', 'conflicting_finish_reason')
    this.finishReason = reason
  }

  private processMessage(message: RecordValue, events: Array<SSEOutput>, isStreaming: boolean): void {
    if (Object.hasOwn(message, 'phase'))
      this.processMessagePhase(message.phase)
    if (Object.hasOwn(message, 'content'))
      this.processContent(message.content, events)
    if (Object.hasOwn(message, 'refusal'))
      this.processRefusal(message.refusal, events)
    this.processReasoning(message)
    if (Object.hasOwn(message, 'tool_calls'))
      this.processToolCalls(message.tool_calls, events, isStreaming)
  }

  private processMessagePhase(value: unknown): void {
    if (value === null || value === undefined)
      return
    if (value !== 'commentary' && value !== 'final_answer')
      throw invalidUpstream('Upstream Chat Completions message phase is invalid.', 'invalid_upstream_phase')
    if (this.messagePhase && this.messagePhase !== value)
      throw invalidUpstream('Upstream Chat Completions returned conflicting message phases.', 'conflicting_upstream_phase')
    this.messagePhase = value
    if (this.messageState)
      this.messageState.phase = value
  }

  private processContent(content: unknown, events: Array<SSEOutput>): void {
    if (content === null || content === undefined)
      return
    if (typeof content === 'string') {
      this.appendMessageDelta('text', content, events)
      return
    }
    if (!Array.isArray(content))
      throw invalidUpstream('Upstream Chat Completions content is invalid.', 'invalid_upstream_content')

    for (const part of content) {
      if (!isRecord(part))
        throw invalidUpstream('Upstream Chat Completions content part is invalid.', 'invalid_upstream_content')
      if (part.type === 'text' && typeof part.text === 'string') {
        this.appendMessageDelta('text', part.text, events)
        continue
      }
      if (part.type === 'refusal' && typeof part.refusal === 'string') {
        this.processRefusal(part.refusal, events)
        continue
      }
      throw invalidUpstream('Upstream Chat Completions content part is unsupported.', 'unsupported_upstream_content')
    }
  }

  private processRefusal(value: unknown, events: Array<SSEOutput>): void {
    if (value === null || value === undefined)
      return
    if (typeof value !== 'string')
      throw invalidUpstream('Upstream Chat Completions refusal is invalid.', 'invalid_upstream_refusal')
    this.appendMessageDelta('refusal', value, events)
  }

  private appendMessageDelta(kind: 'text' | 'refusal', value: string, events: Array<SSEOutput>): void {
    if (!value)
      return
    this.reserveOutputChars(value)
    const message = this.ensureMessage(events)
    let part = message.parts.find(candidate => candidate.kind === kind)
    if (!part) {
      part = {
        kind,
        contentIndex: message.parts.length,
        text: '',
        added: false,
      }
      message.parts.push(part)
      this.emitContentPartAdded(message, part, events)
    }
    part.text += value
    events.push(this.emit({
      type: kind === 'text' ? 'response.output_text.delta' : 'response.refusal.delta',
      output_index: message.outputIndex,
      item_id: message.id,
      content_index: part.contentIndex,
      delta: value,
    }))
  }

  private processReasoning(message: RecordValue): void {
    if (this.reasoningOmissionReported)
      return
    const hasReasoning = REASONING_FIELDS
      .some(key => message[key] !== undefined && message[key] !== null && message[key] !== '')
    if (!hasReasoning)
      return
    this.reasoningOmissionReported = true
    this.options.onTranslationIssue?.({
      kind: 'lossy_reasoning_omitted',
      severity: 'warning',
      message: 'Provider reasoning was omitted because its state is not portable to Responses.',
    })
  }

  private processToolCalls(value: unknown, events: Array<SSEOutput>, isStreaming: boolean): void {
    if (value === null || value === undefined)
      return
    if (!Array.isArray(value))
      throw invalidUpstream('Upstream Chat Completions tool_calls is invalid.', 'invalid_upstream_tool_calls')

    const seenIndices = new Set<number>()
    for (const [ordinal, rawToolCall] of value.entries()) {
      if (!isRecord(rawToolCall))
        throw invalidUpstream('Upstream Chat Completions tool call is invalid.', 'invalid_upstream_tool_call')
      const rawIndex = rawToolCall.index
      const index = rawIndex === undefined && !isStreaming ? ordinal : rawIndex
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0)
        throw invalidUpstream('Upstream Chat Completions tool call index is invalid.', 'invalid_upstream_tool_call')
      if (seenIndices.has(index))
        throw invalidUpstream('Upstream Chat Completions contained duplicate tool call indices.', 'conflicting_upstream_tool_call')
      seenIndices.add(index)
      if (!this.toolCalls.has(index) && this.toolCalls.size >= MAX_TOOL_CALLS)
        throw invalidUpstream('Upstream Chat Completions returned too many tool calls.', 'upstream_output_too_large')

      const state = this.toolCalls.get(index) ?? {
        kind: 'tool' as const,
        upstreamIndex: index,
        arguments: '',
        emittedArgumentLength: 0,
      }
      const id = readOptionalString(rawToolCall, 'id')
      if (id) {
        if (state.upstreamId && state.upstreamId !== id)
          throw invalidUpstream('Upstream Chat Completions returned conflicting tool call IDs.', 'conflicting_upstream_tool_call')
        const existingIndex = this.toolCallIds.get(id)
        if (existingIndex !== undefined && existingIndex !== index)
          throw invalidUpstream('Upstream Chat Completions returned duplicate tool call IDs.', 'conflicting_upstream_tool_call')
        if (!state.upstreamId)
          this.reserveOutputChars(id)
        this.toolCallIds.set(id, index)
        state.upstreamId = id
      }

      const functionValue = rawToolCall.function
      if (functionValue !== undefined && !isRecord(functionValue))
        throw invalidUpstream('Upstream Chat Completions tool function is invalid.', 'invalid_upstream_tool_call')
      if (isRecord(functionValue)) {
        const name = readOptionalString(functionValue, 'name')
        if (name) {
          if (state.name && state.name !== name)
            throw invalidUpstream('Upstream Chat Completions returned conflicting tool names.', 'conflicting_upstream_tool_call')
          if (!state.name)
            this.reserveOutputChars(name)
          state.name = name
        }
        if (Object.hasOwn(functionValue, 'arguments')) {
          const argumentsValue = functionValue.arguments
          if (typeof argumentsValue !== 'string')
            throw invalidUpstream('Upstream Chat Completions tool arguments are invalid.', 'invalid_upstream_tool_arguments')
          if (argumentsValue) {
            this.reserveOutputChars(argumentsValue)
            state.arguments += argumentsValue
          }
        }
      }

      this.resolveToolMetadata(state)
      this.toolCalls.set(index, state)
      this.openToolIfReady(state, events)
    }
  }

  private reserveOutputChars(fragment: string): void {
    if (this.outputChars + fragment.length > this.maxOutputChars)
      throw invalidUpstream('Upstream Chat Completions exceeded the buffered output limit.', 'upstream_output_too_large')
    this.outputChars += fragment.length
  }

  private resolveToolMetadata(state: ToolCallState): void {
    if (!state.name || state.metadata)
      return

    const metadata = this.findToolMetadata(state.name)
    if (!metadata)
      throw invalidUpstream('Upstream Chat Completions returned an unknown tool call.', 'unknown_upstream_tool')
    state.metadata = metadata
  }

  private findToolMetadata(upstreamName: string): ResponsesChatTool | undefined {
    const direct = this.toolMap.get(upstreamName)
    if (direct)
      return direct

    // Accept a canonical name only when unambiguous; never derive a namespace or alias from provider output.
    let match: ResponsesChatTool | undefined
    for (const metadata of this.toolMap.values()) {
      if (metadata.name !== upstreamName)
        continue
      if (match)
        return undefined
      match = metadata
    }
    return match
  }

  private openToolIfReady(state: ToolCallState, events: Array<SSEOutput>): void {
    if (!state.name || !state.upstreamId || !state.metadata)
      return
    if (state.outputIndex === undefined) {
      const custom = state.metadata.type === 'custom'
      state.outputIndex = this.nextOutputIndex++
      state.itemId = makeResponseId(custom ? 'ctc' : 'fc')
      state.callId = state.upstreamId
      this.outputStates.push(state)
      events.push(this.emit({
        type: 'response.output_item.added',
        output_index: state.outputIndex,
        item: buildToolItem(state, 'in_progress', { valid: false }),
      }))
    }

    if (state.metadata.type === 'function' && state.arguments.length > state.emittedArgumentLength) {
      const delta = state.arguments.slice(state.emittedArgumentLength)
      state.emittedArgumentLength = state.arguments.length
      events.push(this.emit({
        type: 'response.function_call_arguments.delta',
        output_index: state.outputIndex,
        item_id: state.itemId,
        delta,
      }))
    }
  }

  private ensureMessage(events: Array<SSEOutput>): MessageState {
    if (this.messageState)
      return this.messageState

    const state: MessageState = {
      kind: 'message',
      id: makeResponseId('msg'),
      outputIndex: this.nextOutputIndex++,
      parts: [],
      ...(this.messagePhase ? { phase: this.messagePhase } : {}),
    }
    this.messageState = state
    this.outputStates.push(state)
    events.push(this.emit({
      type: 'response.output_item.added',
      output_index: state.outputIndex,
      item: buildMessageItem(state, 'in_progress'),
    }))
    return state
  }

  private emitContentPartAdded(
    message: MessageState,
    part: MessagePartState,
    events: Array<SSEOutput>,
  ): void {
    if (part.added)
      return
    part.added = true
    const content = part.kind === 'text'
      ? buildTextBlock('')
      : { type: 'refusal', refusal: '' }
    events.push(this.emit({
      type: 'response.content_part.added',
      output_index: message.outputIndex,
      item_id: message.id,
      content_index: part.contentIndex,
      part: content,
    }))
  }

  private ensureResponseCreated(events: Array<SSEOutput>): void {
    if (this.responseCreated)
      return
    this.responseCreated = true
    const response = buildResponsesResult({
      responseId: this.responseId,
      createdAt: this.responseCreatedAt,
      model: this.model,
      payload: this.payload,
      status: 'in_progress',
      output: [],
      outputText: '',
      usage: null,
      error: null,
      incompleteDetails: null,
    })
    events.push(this.emit({
      type: 'response.created',
      response: this.mapLifecycleResponse(response),
    }))
    events.push(this.emit({
      type: 'response.in_progress',
      response: this.mapLifecycleResponse(response),
    }))
  }

  private finish(
    status: 'completed' | 'incomplete' | 'failed',
    incompleteDetails: ResponseIncompleteDetails | null,
    errorMessage?: string,
    emitError = true,
  ): SSEOutput[] {
    if (this.isDone)
      return []

    let finalStatus = status
    let finalIncompleteDetails = incompleteDetails
    let finalErrorMessage = errorMessage
    let validations = new Map<ToolCallState, ToolValidation>()

    try {
      validations = validateToolCalls(this.payload, this.toolCalls, status)
    }
    catch (error) {
      const failure = error instanceof TranslationFailure
        ? error
        : invalidUpstream('Upstream Chat Completions tool output was invalid.', 'invalid_upstream_tool_call')
      this.translationFailureValue = failure
      finalStatus = 'failed'
      finalIncompleteDetails = null
      finalErrorMessage = failure.message
    }

    const events: Array<SSEOutput> = []
    if (!this.responseCreated)
      this.ensureResponseCreated(events)
    events.push(...this.closeOutputStates(finalStatus, validations))

    if (finalStatus === 'failed' && emitError) {
      events.push(this.emit({
        type: 'error',
        code: this.translationFailureValue?.kind ?? 'upstream_chat_error',
        message: finalErrorMessage ?? 'Upstream Chat Completions response failed.',
        param: null,
      }))
    }

    const outputText = this.messageState?.parts
      .filter(part => part.kind === 'text')
      .map(part => part.text)
      .join('') ?? ''
    const response = buildResponsesResult({
      responseId: this.responseId,
      createdAt: this.responseCreatedAt,
      model: this.model,
      payload: this.payload,
      status: finalStatus,
      output: buildOutputItems(this.outputStates, finalStatus, validations),
      outputText,
      usage: this.usage,
      error: finalStatus === 'failed'
        ? { message: finalErrorMessage ?? 'Upstream Chat Completions response failed.', type: 'server_error' }
        : null,
      incompleteDetails: finalIncompleteDetails,
    })
    const mapped = this.mapLifecycleResponse(response)
    this.terminalResponseValue = mapped
    if (!this.terminalCallbackCalled) {
      this.terminalCallbackCalled = true
      this.options.onTerminalResponse?.(mapped)
    }

    const terminalEventType = finalStatus === 'completed'
      ? 'response.completed'
      : finalStatus === 'incomplete'
        ? 'response.incomplete'
        : 'response.failed'
    events.push(this.emit({ type: terminalEventType, response: mapped }))
    return events
  }

  private closeOutputStates(
    status: 'completed' | 'incomplete' | 'failed',
    validations: Map<ToolCallState, ToolValidation>,
  ): Array<SSEOutput> {
    const events: Array<SSEOutput> = []
    const itemStatus = status === 'completed' ? 'completed' : 'incomplete'

    for (const state of this.outputStates) {
      if (state.kind === 'message') {
        for (const part of state.parts) {
          if (part.kind === 'text') {
            events.push(this.emit({
              type: 'response.output_text.done',
              output_index: state.outputIndex,
              item_id: state.id,
              content_index: part.contentIndex,
              text: part.text,
            }))
            events.push(this.emit({
              type: 'response.content_part.done',
              output_index: state.outputIndex,
              item_id: state.id,
              content_index: part.contentIndex,
              part: buildTextBlock(part.text),
            }))
          }
          else {
            events.push(this.emit({
              type: 'response.refusal.done',
              output_index: state.outputIndex,
              item_id: state.id,
              content_index: part.contentIndex,
              refusal: part.text,
            }))
            events.push(this.emit({
              type: 'response.content_part.done',
              output_index: state.outputIndex,
              item_id: state.id,
              content_index: part.contentIndex,
              part: { type: 'refusal', refusal: part.text },
            }))
          }
        }
        events.push(this.emit({
          type: 'response.output_item.done',
          output_index: state.outputIndex,
          item: buildMessageItem(state, itemStatus),
        }))
        continue
      }

      const validation = validations.get(state)
      if (!validation?.valid || status !== 'completed' || state.outputIndex === undefined || !state.itemId)
        continue

      if (state.metadata?.type === 'custom') {
        const input = validation.customInput ?? ''
        events.push(this.emit({
          type: 'response.custom_tool_call_input.delta',
          output_index: state.outputIndex,
          item_id: state.itemId,
          delta: input,
        }))
        const doneEvent: Omit<ResponseCustomToolCallInputDoneEvent, 'sequence_number'> = {
          type: 'response.custom_tool_call_input.done',
          output_index: state.outputIndex,
          item_id: state.itemId,
          input,
        }
        events.push(this.emit(doneEvent))
      }
      else {
        events.push(this.emit({
          type: 'response.function_call_arguments.done',
          output_index: state.outputIndex,
          item_id: state.itemId,
          name: state.metadata?.name ?? state.name ?? '',
          arguments: state.arguments,
        }))
      }
      events.push(this.emit({
        type: 'response.output_item.done',
        output_index: state.outputIndex,
        item: buildToolItem(state, itemStatus, validation),
      }))
    }
    return events
  }

  private mapLifecycleResponse(response: ResponsesResult): ResponsesResult {
    return this.options.mapResponse
      ? this.options.mapResponse(response)
      : response
  }

  private emit(event: RecordValue & { type: string }): SSEOutput {
    return {
      event: event.type,
      data: JSON.stringify({
        ...event,
        sequence_number: this.nextSequenceNumber++,
      }),
    }
  }

  private fail(error: unknown): SSEOutput[] {
    if (this.isDone)
      return []

    const failure = error instanceof TranslationFailure
      ? error
      : invalidUpstream('Upstream Chat Completions response is invalid.', 'invalid_upstream_response')
    this.translationFailureValue = failure
    const message = safeErrorMessage(failure)
    const events: Array<SSEOutput> = []
    this.ensureResponseCreated(events)
    events.push(this.emit({
      type: 'error',
      code: failure.kind,
      message,
      param: null,
    }))
    events.push(...this.finish('failed', null, message, false))
    return events
  }
}
