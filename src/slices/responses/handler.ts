import type { ResponsesStrategyContext } from './strategy-registry'
import type { ProxyEffectId } from '~/observability/effects'
import type { ParsedRequest, PipelineResult } from '~/pipeline/runner'
import type { ResponsesChatRequest } from '~/slices/responses/translators/chat-bridge-types'
import type { ResponseFunctionTool, ResponseInputItem, ResponsesPayload, ResponsesResult, ResponseTool } from '~/types'
import consola from 'consola'
import { supportsEndpoint } from '~/core/capabilities'
import { normalizeResponsesRequestContext } from '~/core/capi'
import { getResponsesRequestOptions } from '~/core/responses-upstream/context-management'
import { normalizeFunctionParametersSchemaForCopilotWithChangeMetadata } from '~/core/responses-upstream/function-schema'
import { clampResponsesReasoningEffort } from '~/core/responses-upstream/parameter-filter'

import { createResponsesTerminalObservers, shapeResponsesUpstreamPayload } from '~/core/responses-upstream/upstream'
import { throwInvalidRequestError, withTranslationErrors } from '~/lib/error'
import { runPipeline } from '~/pipeline/runner'
import { translateResponsesToChat } from '~/slices/responses/translators/responses-to-chat'
import { configStore, RESPONSES_ENDPOINT, runtimeStore } from '~/state'
import { resolveResponsesStrategyName } from './capabilities'
import { decorateStoredResponse, persistEmulatorResponse, prepareEmulatorRequest } from './emulator'
import { checkResponsesFallbackTarget } from './fallback-eligibility'
import { parseResponsesPayload } from './schema'
import { responsesStrategyRegistry } from './strategy-registry'

const HTTP_URL_RE = /^https?:\/\//i

const RESPONSES_STRATEGY_EFFECTS: Record<string, ProxyEffectId> = {
  'responses-passthrough': 'strategy.responses_passthrough',
  'responses-chat-completions': 'strategy.responses_chat_completions',
}

function parseResponsesRequest(body: unknown, headers: Headers): ParsedRequest<ResponsesPayload> {
  const payload = parseResponsesPayload(body)
  return { payload, meta: { requestContext: normalizeResponsesRequestContext(payload, headers) } }
}

export interface ResponsesCoreParams {
  body: unknown
  signal: AbortSignal
  headers: Headers
  requestId: string
  callerRequestId?: string
}

export type ResponsesCoreResult = PipelineResult

/**
 * Core handler for responses endpoint. Orchestrates the standard pipeline
 * (ingest → transform → dispatch) via runPipeline, with the responses-specific
 * emulator request prep, tool/input policies, and context management applied
 * through the afterIngest / afterTransform lifecycle hooks.
 */
export async function handleResponsesCore(
  { body, signal, headers, requestId, callerRequestId }: ResponsesCoreParams,
): Promise<ResponsesCoreResult> {
  const emulatorMode = configStore.isEmulatorEnabled()
  let originalPayload: ResponsesPayload | undefined
  let emulatorPrepared: ReturnType<typeof prepareEmulatorRequest> | undefined
  let chatRequest: ResponsesChatRequest | undefined

  const pipelineResult = await runPipeline<ResponsesPayload, ResponsesStrategyContext>(
    { body, signal, headers, requestId, callerRequestId },
    {
      parse: parseResponsesRequest,
      strategyEffect: name => RESPONSES_STRATEGY_EFFECTS[name],
      strategyRegistry: responsesStrategyRegistry,
      checkFallbackTarget: checkResponsesFallbackTarget,
      afterIngest({ payload }) {
        originalPayload = payload
        emulatorPrepared = emulatorMode ? prepareEmulatorRequest(payload) : undefined
        return emulatorPrepared?.upstreamPayload ?? payload
      },
      afterTransform({ payload, selectedModel, meta }) {
        chatRequest = undefined
        if (selectedModel && resolveResponsesStrategyName(selectedModel) === 'responses-chat-completions') {
          if (!emulatorMode && originalPayload?.store !== false) {
            throwInvalidRequestError(
              'store defaults to true and requires the local Responses emulator; set store=false for stateless Chat translation.',
              'store',
              'unsupported_responses_state',
            )
          }
          if (clampResponsesReasoningEffort(payload, selectedModel))
            runtimeStore.requests.recordEffect(requestId, 'responses.reasoning_effort_lowered')
          chatRequest = withTranslationErrors(() => translateResponsesToChat(payload, selectedModel, {
            allowApplyPatchGrammar: configStore.isFunctionApplyPatchEnabled(),
            requestContext: meta.requestContext,
          }))
          for (const issue of chatRequest.issues) {
            runtimeStore.requests.recordEffect(requestId, 'responses.chat_translation_lossy')
            consola.warn(`Responses Chat translation: ${issue.kind}`)
          }
          return
        }
        const toolEffects = applyResponsesToolTransforms(payload)
        if (toolEffects.applyPatch > 0) {
          runtimeStore.requests.recordEffect(
            requestId,
            'responses.function_apply_patch',
            toolEffects.applyPatch,
          )
        }
        if (toolEffects.functionSchemas > 0) {
          runtimeStore.requests.recordEffect(
            requestId,
            'responses.function_schema_normalized',
            toolEffects.functionSchemas,
          )
        }

        const inputEffects = applyResponsesInputPolicies(payload)
        if (inputEffects.storeDisabled)
          runtimeStore.requests.recordEffect(requestId, 'responses.store_disabled')
        if (inputEffects.filteredItems > 0) {
          runtimeStore.requests.recordEffect(
            requestId,
            'responses.input_items_filtered',
            inputEffects.filteredItems,
          )
        }

        // Validate the model before the shared upstream tail: a locally
        // rejected request sends nothing upstream, so it records no shaping
        // effects.
        if (!selectedModel) {
          throwInvalidRequestError(
            'The selected model could not be resolved.',
            'model',
          )
        }
        if (!supportsEndpoint(selectedModel, RESPONSES_ENDPOINT)) {
          throwInvalidRequestError(
            'The selected model does not support the responses endpoint.',
            'model',
          )
        }

        shapeResponsesUpstreamPayload(payload, selectedModel, requestId)
        if (clampResponsesReasoningEffort(payload, selectedModel))
          runtimeStore.requests.recordEffect(requestId, 'responses.reasoning_effort_lowered')
      },
      buildStrategyContext({ payload, meta, selectedModel, routeTarget, callContext, upstreamSignal, recovery }) {
        const { vision, initiator } = getResponsesRequestOptions(payload)
        const prepared = emulatorPrepared
        const requestPayload = originalPayload ?? payload
        let effectiveInputItems: Array<ResponseInputItem> | undefined
        if (prepared?.shouldStore) {
          effectiveInputItems = Array.isArray(payload.input)
            ? structuredClone(payload.input)
            : []
        }
        const strategyRequestId = recovery.requestId
        const terminalObservers = createResponsesTerminalObservers(strategyRequestId, upstreamSignal)
        return {
          requestId: strategyRequestId,
          routeTarget,
          callContext,
          payload,
          chatRequest,
          upstreamSignal,
          requestContext: meta.requestContext ?? {},
          vision,
          initiator,
          decorateResponse: prepared
            ? (response: ResponsesResult) => decorateStoredResponse(
                { ...response, model: selectedModel?.id ?? response.model },
                requestPayload,
                prepared,
              )
            : undefined,
          onTerminalResponse(terminalResponse: ResponsesResult) {
            terminalObservers.onTerminalResponse(terminalResponse)
            if (effectiveInputItems) {
              persistEmulatorResponse(
                terminalResponse,
                effectiveInputItems,
              )
            }
          },
          onStreamEndWithoutTerminal: terminalObservers.onStreamEndWithoutTerminal,
        }
      },
    },
  )

  return pipelineResult
}

function applyResponsesToolTransforms(
  payload: ResponsesPayload,
): { applyPatch: number, functionSchemas: number } {
  if (!Array.isArray(payload.tools)) {
    return { applyPatch: 0, functionSchemas: 0 }
  }

  const applyPatchEnabled = configStore.isFunctionApplyPatchEnabled()
  let applyPatch = 0
  let functionSchemas = 0
  payload.tools = payload.tools.map((tool) => {
    let transformed = tool
    if (
      applyPatchEnabled
      && tool.type === 'custom'
      && typeof tool.name === 'string'
      && tool.name === 'apply_patch'
    ) {
      applyPatch++
      transformed = {
        type: 'function',
        name: tool.name,
        description: 'Use the `apply_patch` tool to edit files',
        parameters: {
          type: 'object',
          properties: {
            input: {
              type: 'string',
              description: 'The entire contents of the apply_patch command',
            },
          },
          required: ['input'],
        },
        strict: false,
      }
    }

    if (!isResponseFunctionTool(transformed))
      return transformed

    const normalized = normalizeResponseFunctionTool(transformed)
    if (normalized.changed)
      functionSchemas++
    return normalized.tool
  })

  return { applyPatch, functionSchemas }
}

function isResponseFunctionTool(tool: ResponseTool): tool is ResponseFunctionTool {
  return tool.type === 'function'
}

function normalizeResponseFunctionTool(
  tool: ResponseFunctionTool,
): { tool: ResponseFunctionTool, changed: boolean } {
  // Forward the caller's `strict`; omit the key entirely when they sent none.
  //
  // `strict` has three states, not two: probed 2026-08-06
  // (`scripts/probes/tool-strict.ts`), a schema whose `required` names a key
  // absent from `properties` returns 200 with the key omitted and 400 with
  // `strict: false` — upstream runs a different validator when the key is
  // present at all. `null` is folded into omission rather than forwarded,
  // since the type permits it and forwarding it would trip that validator.
  //
  // `strict` is destructured out of the spread so a caller-sent `null` is
  // dropped rather than carried through by `...rest`.
  const { strict, ...rest } = tool
  const parameters = normalizeFunctionParametersSchemaForCopilotWithChangeMetadata(
    tool.parameters,
  )
  const changed = parameters.changed || strict === null
  if (!changed)
    return { tool, changed: false }

  return {
    tool: {
      ...rest,
      parameters: parameters.schema,
      ...(strict != null ? { strict } : {}),
    },
    changed: true,
  }
}

function applyResponsesInputPolicies(
  payload: ResponsesPayload,
): { storeDisabled: boolean, filteredItems: number } {
  // Copilot's GPT Responses boundary rejects store=true and remains stateless
  // when the field is omitted. Send the one explicitly supported mode; IDs in
  // successful responses are identities, not durable resource references.
  const storeDisabled = payload.store !== false
  payload.store = false

  const filteredItems = stripUnresolvableInputItems(payload)
  rejectUnsupportedRemoteImageUrls(payload)
  return { storeDisabled, filteredItems }
}

/**
 * Remove input items that Copilot cannot resolve and would trigger 404:
 * - `item_reference` items (Copilot does not resolve returned item IDs later)
 * - `function_call_output` items whose `call_id` has no matching prior
 *   `function_call` in the same input array (orphaned outputs)
 */
function stripUnresolvableInputItems(payload: ResponsesPayload): number {
  if (!Array.isArray(payload.input)) {
    return 0
  }

  const functionCallIds = new Set<string>()
  for (const item of payload.input) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const rec = item as Record<string, unknown>
    if (rec.type === 'function_call' && typeof rec.call_id === 'string') {
      functionCallIds.add(rec.call_id)
    }
  }

  const originalLength = payload.input.length
  payload.input = payload.input.filter((item) => {
    if (typeof item !== 'object' || item === null) {
      return true
    }

    const rec = item as Record<string, unknown>

    if (rec.type === 'item_reference') {
      return false
    }

    if (
      rec.type === 'function_call_output'
      && typeof rec.call_id === 'string'
      && !functionCallIds.has(rec.call_id)
    ) {
      return false
    }

    return true
  })

  if (payload.input.length !== originalLength) {
    consola.debug(
      `Stripped ${originalLength - payload.input.length} unresolvable input items`
      + ` (item_reference / orphaned function_call_output)`,
    )
  }
  return originalLength - payload.input.length
}

function rejectUnsupportedRemoteImageUrls(payload: ResponsesPayload): void {
  if (
    !Array.isArray(payload.input)
    || !containsRemoteImageUrl(payload.input)
  ) {
    return
  }

  throwInvalidRequestError(
    'The selected Copilot endpoint does not support external image URLs on the Responses API. Use file_id or data URL image input instead.',
    'input',
    'unsupported_input_image_remote_url',
  )
}

function containsRemoteImageUrl(value: unknown): boolean {
  if (!value) {
    return false
  }
  if (Array.isArray(value)) {
    return value.some(entry => containsRemoteImageUrl(entry))
  }
  if (typeof value !== 'object') {
    return false
  }

  const record = value as Record<string, unknown>
  if (
    record.type === 'input_image'
    && typeof record.image_url === 'string'
    && HTTP_URL_RE.test(record.image_url)
  ) {
    return true
  }

  return Object.values(record).some(entry => containsRemoteImageUrl(entry))
}
