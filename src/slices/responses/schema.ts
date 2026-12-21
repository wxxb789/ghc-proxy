import type {
  ResponsesInputTokensPayload,
  ResponsesPayload,
} from '~/types'

import { z } from 'zod'

import {
  finiteNumberSchema,
  jsonObjectSchema,
  nonNegativeIntegerSchema,
  parsePayload,
} from '~/pipeline/validation-shared'
import { configStore } from '~/state'

import { REASONING_EFFORT_VALUES } from '~/types'

// ── Content Schemas ──

/**
 * Marks where a reusable cache prefix ends. Only models with explicit prompt
 * caching accept it — probed 2026-07-26, gpt-5.6 returns 200 while gpt-5.5 and
 * earlier return `400 prompt_cache_breakpoint is not supported on this model`
 * (`scripts/probes/prompt-caching.ts`).
 *
 * `explicit` is the only documented mode.
 */
const promptCacheBreakpointSchema = z.object({
  mode: z.literal('explicit'),
}).loose()

const responsesInputTextSchema = z.object({
  type: z.enum(['input_text', 'output_text']),
  text: z.string(),
  prompt_cache_breakpoint: promptCacheBreakpointSchema.nullable().optional(),
}).loose()

const responsesInputImageSchema = z.object({
  type: z.literal('input_image'),
  image_url: z.string().nullable().optional(),
  file_id: z.string().nullable().optional(),
  detail: z.enum(['low', 'high', 'auto', 'original']).optional(),
  prompt_cache_breakpoint: promptCacheBreakpointSchema.nullable().optional(),
}).loose().superRefine((item, ctx) => {
  if (!item.image_url && !item.file_id) {
    ctx.addIssue({
      code: 'custom',
      message: 'input_image requires image_url or file_id',
    })
  }
})

const responsesFunctionCallOutputImageSchema = z.object({
  type: z.literal('input_image'),
  image_url: z.string().nullable().optional(),
  file_id: z.string().nullable().optional(),
  detail: z.enum(['low', 'high', 'auto', 'original']).optional(),
}).loose()

const responsesInputFileSchema = z.object({
  type: z.literal('input_file'),
  file_id: z.string().nullable().optional(),
  file_url: z.string().nullable().optional(),
  file_data: z.string().nullable().optional(),
  filename: z.string().nullable().optional(),
}).loose().superRefine((item, ctx) => {
  if (!item.file_id && !item.file_url && !item.file_data) {
    ctx.addIssue({
      code: 'custom',
      message: 'input_file requires file_id, file_url, or file_data',
    })
  }

  if (item.file_data && !item.filename) {
    ctx.addIssue({
      code: 'custom',
      message: 'input_file with file_data requires filename',
    })
  }
})

function forwardExplicitSchemaIssues(
  value: unknown,
  schema: z.ZodType,
  ctx: z.core.$RefinementCtx,
): void {
  const result = schema.safeParse(value)
  if (result.success) {
    return
  }

  for (const issue of result.error.issues) {
    ctx.addIssue({ ...issue })
  }
}

function createUnknownContentSchema(inputImageSchema: z.ZodType) {
  const explicitSchemas = new Map<string, z.ZodType>([
    ['input_text', responsesInputTextSchema],
    ['output_text', responsesInputTextSchema],
    ['input_image', inputImageSchema],
    ['input_file', responsesInputFileSchema],
  ])

  return z.object({
    type: z.string().min(1),
  }).catchall(z.unknown()).superRefine((item, ctx) => {
    const schema = explicitSchemas.get(item.type)
    if (schema) {
      forwardExplicitSchemaIssues(item, schema, ctx)
    }
  })
}

const responsesUnknownContentSchema = createUnknownContentSchema(responsesInputImageSchema)
const responsesUnknownFunctionCallOutputContentSchema = createUnknownContentSchema(
  responsesFunctionCallOutputImageSchema,
)

const responsesInputContentSchema = z.union([
  responsesInputTextSchema,
  responsesInputImageSchema,
  responsesInputFileSchema,
  responsesUnknownContentSchema,
])

const responsesFunctionCallOutputContentSchema = z.union([
  responsesInputTextSchema,
  responsesFunctionCallOutputImageSchema,
  responsesInputFileSchema,
  responsesUnknownFunctionCallOutputContentSchema,
])

// ── Input Item Schemas ──

const responsesMessageSchema = z.object({
  type: z.literal('message').optional(),
  role: z.enum(['user', 'assistant', 'system', 'developer']),
  content: z.union([
    z.string(),
    z.array(responsesInputContentSchema),
  ]).optional(),
  status: z.string().optional(),
  phase: z.enum(['commentary', 'final_answer']).optional(),
}).loose()

const responsesFunctionCallSchema = z.object({
  type: z.literal('function_call'),
  call_id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.string(),
  status: z.enum(['in_progress', 'completed', 'incomplete']).optional(),
}).loose()

const responsesFunctionCallOutputSchema = z.object({
  type: z.literal('function_call_output'),
  call_id: z.string().min(1).nullable().optional(),
  output: z.union([
    z.string(),
    z.array(responsesFunctionCallOutputContentSchema),
  ]),
  status: z.enum(['in_progress', 'completed', 'incomplete']).nullable().optional(),
}).loose()

const responsesReasoningSummarySchema = z.object({
  type: z.literal('summary_text'),
  text: z.string(),
}).loose()

const responsesReasoningInputSchema = z.object({
  id: z.string().optional(),
  type: z.literal('reasoning'),
  summary: z.array(responsesReasoningSummarySchema).optional(),
  encrypted_content: z.string().nullable().optional(),
  status: z.enum(['in_progress', 'completed', 'incomplete']).optional(),
}).loose()

const responsesCompactionInputSchema = z.object({
  id: z.string().min(1),
  type: z.literal('compaction'),
  encrypted_content: z.string().min(1),
}).loose()

const responsesItemReferenceInputSchema = z.object({
  type: z.literal('item_reference'),
  id: z.string().min(1),
}).loose()

const explicitInputItemSchemas = new Map<string, z.ZodType>([
  ['message', responsesMessageSchema],
  ['function_call', responsesFunctionCallSchema],
  ['function_call_output', responsesFunctionCallOutputSchema],
  ['reasoning', responsesReasoningInputSchema],
  ['compaction', responsesCompactionInputSchema],
  ['item_reference', responsesItemReferenceInputSchema],
])

const responsesUnknownInputItemSchema = z.object({
  type: z.string().min(1),
}).catchall(z.unknown()).superRefine((item, ctx) => {
  const schema = explicitInputItemSchemas.get(item.type)
  if (schema) {
    forwardExplicitSchemaIssues(item, schema, ctx)
  }
})

const responsesInputItemSchema = z.union([
  responsesMessageSchema,
  responsesFunctionCallSchema,
  responsesFunctionCallOutputSchema,
  responsesReasoningInputSchema,
  responsesCompactionInputSchema,
  responsesItemReferenceInputSchema,
  responsesUnknownInputItemSchema,
])

// ── Tool Schemas ──

const responsesFunctionToolSchema = z.object({
  type: z.literal('function'),
  name: z.string().min(1),
  parameters: jsonObjectSchema.nullable().optional(),
  // `.nullable()` to match `ResponseFunctionTool.strict` and its sibling fields
  // here. A client sending an explicit `null` means "unset", which the handler
  // folds into omission rather than forwarding — rejecting it at ingress would
  // 400 a request the proxy knows exactly what to do with.
  strict: z.boolean().nullable().optional(),
  description: z.string().nullable().optional(),
}).loose()

const responsesUnknownToolSchema = z.object({
  type: z.string().min(1),
}).catchall(z.unknown()).superRefine((tool, ctx) => {
  if (tool.type === 'function') {
    forwardExplicitSchemaIssues(tool, responsesFunctionToolSchema, ctx)
  }
})

const responsesToolSchema = z.union([
  responsesFunctionToolSchema,
  responsesUnknownToolSchema,
])

const responsesToolChoiceSchema = z.union([
  z.literal('none'),
  z.literal('auto'),
  z.literal('required'),
  z.object({
    type: z.literal('allowed_tools'),
    mode: z.enum(['auto', 'required']),
    tools: z.array(jsonObjectSchema),
  }).loose(),
  z.object({
    type: z.enum([
      'file_search',
      'web_search',
      'web_search_2025_08_26',
      'web_search_preview',
      'web_search_preview_2025_03_11',
      'computer_use_preview',
      'code_interpreter',
      'image_generation',
      'apply_patch',
      'shell',
    ]),
  }).loose(),
  z.object({
    type: z.literal('function'),
    name: z.string().min(1),
  }).loose(),
  z.object({
    type: z.literal('mcp'),
    server_label: z.string().min(1),
    name: z.string().min(1).optional(),
  }).loose(),
  z.object({
    type: z.literal('custom'),
    name: z.string().min(1),
  }).loose(),
])

// ── Config Schemas ──

const responsesReasoningConfigSchema = z.object({
  effort: z.enum(REASONING_EFFORT_VALUES).nullable().optional(),
  generate_summary: z.enum(['auto', 'concise', 'detailed']).nullable().optional(),
  summary: z.enum(['auto', 'concise', 'detailed']).nullable().optional(),
}).loose()

const responsesTextFormatTextSchema = z.object({
  type: z.literal('text'),
}).loose()

const responsesTextFormatJsonObjectSchema = z.object({
  type: z.literal('json_object'),
}).loose()

const responsesTextFormatJsonSchemaSchema = z.object({
  type: z.literal('json_schema'),
  name: z.string().min(1),
  schema: jsonObjectSchema,
  description: z.string().nullable().optional(),
  strict: z.boolean().optional(),
}).loose()

const responsesTextConfigSchema = z.object({
  format: z.union([
    responsesTextFormatTextSchema,
    responsesTextFormatJsonObjectSchema,
    responsesTextFormatJsonSchemaSchema,
  ]).nullable().optional(),
  verbosity: z.enum(['low', 'medium', 'high']).nullable().optional(),
}).loose()

const responsesContextManagementSchema = z.object({
  type: z.literal('compaction'),
  compact_threshold: nonNegativeIntegerSchema,
}).loose()

const responsesConversationSchema = z.union([
  z.string().min(1),
  z.object({
    id: z.string().min(1),
  }).loose(),
])

// ── Payload Schemas ──

function createResponsesPayloadSchema(options: {
  requireModel: boolean
}) {
  return z.object({
    background: z.boolean().nullable().optional(),
    model: options.requireModel
      ? z.string().min(1)
      : z.string().min(1).nullable().optional(),
    instructions: z.string().nullable().optional(),
    input: z.union([
      z.string(),
      z.array(responsesInputItemSchema),
      z.null(),
    ]).optional(),
    conversation: responsesConversationSchema.nullable().optional(),
    previous_response_id: z.string().nullable().optional(),
    tools: z.array(responsesToolSchema).nullable().optional(),
    tool_choice: responsesToolChoiceSchema.nullable().optional(),
    temperature: finiteNumberSchema.min(0).max(2).nullable().optional(),
    top_p: finiteNumberSchema.min(0).max(1).nullable().optional(),
    max_output_tokens: nonNegativeIntegerSchema.nullable().optional(),
    max_tool_calls: nonNegativeIntegerSchema.nullable().optional(),
    metadata: z.record(z.string(), z.string()).nullable().optional(),
    stream: z.boolean().nullable().optional(),
    stream_options: z.object({
      include_obfuscation: z.boolean().nullable().optional(),
    }).loose().nullable().optional(),
    safety_identifier: z.string().nullable().optional(),
    prompt_cache_key: z.string().nullable().optional(),
    prompt_cache_options: z.object({
      // `implicit` auto-places a breakpoint on the newest message; `explicit`
      // caches only what the caller marks, so an explicit request with no
      // breakpoint caches nothing at all (probed: cached=0, write=0).
      mode: z.enum(['implicit', 'explicit']).optional(),
      // Upstream: "Invalid value: '1h'. Supported values are: '30m'."
      ttl: z.literal('30m').optional(),
    }).loose().nullable().optional(),
    prompt_cache_retention: z.enum(['in-memory', '24h']).nullable().optional(),
    truncation: z.enum(['auto', 'disabled']).nullable().optional(),
    parallel_tool_calls: z.boolean().nullable().optional(),
    store: z.boolean().nullable().optional(),
    user: z.string().nullable().optional(),
    prompt: z.object({
      id: z.string().min(1),
      variables: z.record(z.string(), z.unknown()).optional(),
      version: z.string().min(1).optional(),
    }).loose().nullable().optional(),
    text: responsesTextConfigSchema.nullable().optional(),
    reasoning: responsesReasoningConfigSchema.nullable().optional(),
    context_management: z.array(responsesContextManagementSchema).nullable().optional(),
    include: z.array(z.string().min(1)).nullable().optional(),
    service_tier: z.enum(['auto', 'default', 'flex', 'scale', 'priority']).nullable().optional(),
  }).loose().superRefine((payload, ctx) => {
    if (Object.hasOwn(payload, 'top_k')) {
      ctx.addIssue({
        code: 'custom',
        message: 'top_k is not supported by the OpenAI Responses API',
        path: ['top_k'],
      })
    }

    if (payload.previous_response_id && payload.conversation) {
      ctx.addIssue({
        code: 'custom',
        message: 'previous_response_id cannot be used together with conversation',
        path: ['previous_response_id'],
      })
    }

    const toolChoice = payload.tool_choice
    if (
      toolChoice
      && typeof toolChoice === 'object'
      && 'name' in toolChoice
      && typeof toolChoice.name === 'string'
      && Array.isArray(payload.tools)
    ) {
      const useFunctionApplyPatch = configStore.isFunctionApplyPatchEnabled()
      const hasDeclaredTool = payload.tools.some((tool) => {
        if (tool.name !== toolChoice.name)
          return false
        if (toolChoice.type === 'custom')
          return tool.type === 'custom'
        return tool.type === 'function'
          || (useFunctionApplyPatch && tool.type === 'custom' && tool.name === 'apply_patch')
      })
      if (!hasDeclaredTool) {
        ctx.addIssue({
          code: 'custom',
          message: toolChoice.type === 'custom'
            ? 'tool_choice.name must reference a declared custom tool'
            : 'tool_choice.name must reference a declared function tool',
          path: ['tool_choice', 'name'],
        })
      }
    }
  })
}

const responsesPayloadSchema = createResponsesPayloadSchema({ requireModel: true })
const responsesInputTokensPayloadSchema = createResponsesPayloadSchema({ requireModel: false })

// ── Parse Functions ──

export function parseResponsesPayload(payload: unknown): ResponsesPayload {
  return parsePayload(responsesPayloadSchema, 'openai.responses', payload) as ResponsesPayload
}

export function parseResponsesInputTokensPayload(payload: unknown): ResponsesInputTokensPayload {
  return parsePayload(responsesInputTokensPayloadSchema, 'openai.responses.input_tokens', payload) as ResponsesInputTokensPayload
}
