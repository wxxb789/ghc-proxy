import type {
  ToolDescriptor,
  ToolKind,
} from './responses-to-chat-validation'
import type { CapiExecutionPlan, CapiToolWithStrict } from '~/core/capi'
import type { ConversationTool, ConversationToolChoice } from '~/core/conversation'
import type { TranslationContext } from '~/translator/anthropic/translation-policy'
import type { Model, ResponsesPayload } from '~/types'

import { isRecord } from '~/util/record'
import { isPinnedApplyPatchGrammar } from './apply-patch-grammar'
import {
  assertKnownKeys,
  failResponsesBridge,
  optionalString,
  recordBridgeIssue,
  requiredString,
  requiredText,
  SIMPLE_FORMAT_KEYS,
  toolKey,
} from './responses-to-chat-validation'

const INVALID_ALIAS_CHARS_RE = /[^\w-]/g
const CHAT_NAME_MAX_LENGTH = 64

const FUNCTION_TOOL_KEYS = new Set([
  'type',
  'name',
  'description',
  'parameters',
  'strict',
  'namespace',
])

const CUSTOM_TOOL_KEYS = new Set([
  'type',
  'name',
  'description',
  'format',
  'namespace',
])

const TOOL_CHOICE_KEYS = new Set(['type', 'name', 'namespace', 'mode', 'tools'])
const ALLOWED_TOOL_KEYS = new Set(['type', 'name', 'namespace'])
const GRAMMAR_KEYS = new Set(['type', 'syntax', 'definition'])

export interface AliasRegistry {
  aliasFor: (key: string) => string
  entries: () => Array<[string, ToolDescriptor]>
}

interface ParsedToolDeclarations {
  ordered: Array<ToolDescriptor>
  byKey: Map<string, ToolDescriptor>
}

function stableHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function sanitizeAliasPart(value: string): string {
  const sanitized = value.replace(INVALID_ALIAS_CHARS_RE, '_')
  return sanitized || 'tool'
}

function aliasCandidate(descriptor: ToolDescriptor): string {
  const name = sanitizeAliasPart(descriptor.name)
  return descriptor.namespace
    ? `${sanitizeAliasPart(descriptor.namespace)}__${name}`
    : name
}

function boundedAlias(descriptor: ToolDescriptor, candidate: string): string {
  const suffix = `_${stableHash(descriptor.key)}`
  if (candidate.length + suffix.length <= CHAT_NAME_MAX_LENGTH) {
    return `${candidate}${suffix}`
  }
  return `${candidate.slice(0, CHAT_NAME_MAX_LENGTH - suffix.length)}${suffix}`
}

export function createAliasRegistry(descriptors: Map<string, ToolDescriptor>): AliasRegistry {
  const ordered = [...descriptors.entries()].sort(([left], [right]) => left.localeCompare(right))
  const candidateCounts = new Map<string, number>()
  for (const [, descriptor] of ordered) {
    const candidate = aliasCandidate(descriptor)
    candidateCounts.set(candidate, (candidateCounts.get(candidate) ?? 0) + 1)
  }

  const aliases = new Map<string, string>()
  const used = new Set<string>()
  for (const [key, descriptor] of ordered) {
    const candidate = aliasCandidate(descriptor)
    let alias = candidate.length <= CHAT_NAME_MAX_LENGTH && candidateCounts.get(candidate) === 1
      ? candidate
      : boundedAlias(descriptor, candidate)
    let collision = 0
    while (used.has(alias)) {
      collision++
      const suffix = `_${stableHash(`${descriptor.key}:${collision}`)}`
      alias = `${candidate.slice(0, Math.max(1, CHAT_NAME_MAX_LENGTH - suffix.length))}${suffix}`
    }
    used.add(alias)
    aliases.set(key, alias)
  }

  return {
    aliasFor(key: string): string {
      const alias = aliases.get(key)
      if (!alias) {
        failResponsesBridge('invalid_tool_alias', `No Chat alias was allocated for tool key ${key}.`)
      }
      return alias
    },
    entries(): Array<[string, ToolDescriptor]> {
      return ordered
    },
  }
}

function parseToolParameters(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (value === undefined || value === null) {
    return { type: 'object', properties: {} }
  }
  if (!isRecord(value)) {
    failResponsesBridge('invalid_tool_schema', `${path} must be a JSON object.`)
  }
  // Preserve caller schema verbatim; native Responses schema normalization must not mutate fallback requests.
  return value
}

export function parseToolDeclarations(
  payload: ResponsesPayload,
  model: Model,
  context: TranslationContext,
  allowApplyPatchGrammar: boolean,
): ParsedToolDeclarations {
  const ordered: Array<ToolDescriptor> = []
  const byKey = new Map<string, ToolDescriptor>()
  if (!Array.isArray(payload.tools)) {
    return { ordered, byKey }
  }

  for (const [index, rawTool] of payload.tools.entries()) {
    if (!isRecord(rawTool)) {
      failResponsesBridge('invalid_tool_schema', `tools[${index}] must be an object.`)
    }
    const type = requiredString(rawTool.type, `tools[${index}].type`)

    let descriptor: ToolDescriptor
    if (type === 'function') {
      assertKnownKeys(rawTool, FUNCTION_TOOL_KEYS, `tools[${index}]`)
      const name = requiredString(rawTool.name, `tools[${index}].name`)
      const namespace = optionalString(rawTool.namespace, `tools[${index}].namespace`)
      const descriptionValue = rawTool.description ?? undefined
      const description = descriptionValue === undefined
        ? undefined
        : requiredText(descriptionValue, `tools[${index}].description`)
      const strict = rawTool.strict ?? undefined
      if (strict !== undefined && typeof strict !== 'boolean') {
        failResponsesBridge('invalid_tool_schema', `tools[${index}].strict must be boolean when provided.`)
      }
      if (strict === true && model.capabilities.supports.structured_outputs !== true) {
        failResponsesBridge(
          'unsupported_structured_output',
          `tools[${index}].strict=true cannot be preserved for model ${model.id}.`,
        )
      }
      if (strict === undefined) {
        recordBridgeIssue(
          context,
          'lossy_function_tool_strict_omitted',
          `tools[${index}] omitted strict; Chat cannot make the Responses strictness promise.`,
        )
      }
      descriptor = {
        key: toolKey('function', name, namespace),
        type: 'function',
        name,
        namespace,
        description,
        parameters: parseToolParameters(rawTool.parameters, `tools[${index}].parameters`),
        ...(strict !== undefined ? { strict } : {}),
        current: true,
      }
    }
    else if (type === 'custom') {
      assertKnownKeys(rawTool, CUSTOM_TOOL_KEYS, `tools[${index}]`)
      const name = requiredString(rawTool.name, `tools[${index}].name`)
      const namespace = optionalString(rawTool.namespace, `tools[${index}].namespace`)
      const descriptionValue = rawTool.description ?? undefined
      const description = descriptionValue === undefined
        ? undefined
        : requiredText(descriptionValue, `tools[${index}].description`)
      const format = rawTool.format
      if (format !== undefined && format !== null) {
        if (!isRecord(format)) {
          failResponsesBridge('unsupported_apply_patch_grammar', `tools[${index}].format must be an object.`)
        }
        const formatType = requiredString(format.type, `tools[${index}].format.type`)
        if (formatType === 'text') {
          assertKnownKeys(format, SIMPLE_FORMAT_KEYS, `tools[${index}].format`)
        }
        else {
          assertKnownKeys(format, GRAMMAR_KEYS, `tools[${index}].format`)
          const syntax = requiredString(format.syntax, `tools[${index}].format.syntax`)
          const definition = requiredString(format.definition, `tools[${index}].format.definition`)
          if (name !== 'apply_patch' || syntax !== 'lark' || formatType !== 'grammar') {
            failResponsesBridge(
              'unsupported_apply_patch_grammar',
              `Custom grammar for ${name} cannot be represented by Chat Completions.`,
            )
          }
          if (!allowApplyPatchGrammar || !isPinnedApplyPatchGrammar(definition)) {
            failResponsesBridge(
              'unsupported_apply_patch_grammar',
              'The apply_patch grammar is not in the pinned bridge allowlist or the shim is disabled.',
            )
          }
          recordBridgeIssue(
            context,
            'lossy_custom_tool_grammar',
            'The apply_patch grammar is lowered to a string-input function tool.',
          )
        }
      }
      descriptor = {
        key: toolKey('custom', name, namespace),
        type: 'custom',
        name,
        namespace,
        description,
        parameters: {
          type: 'object',
          properties: { input: { type: 'string' } },
          required: ['input'],
        },
        current: true,
      }
    }
    else {
      failResponsesBridge('unsupported_hosted_tool', `Tool type ${type} cannot be executed through Chat Completions.`)
    }

    if (byKey.has(descriptor.key)) {
      failResponsesBridge('duplicate_tool', `Tool ${descriptor.name} is declared more than once.`)
    }
    byKey.set(descriptor.key, descriptor)
    ordered.push(descriptor)
  }

  return { ordered, byKey }
}

function resolveToolDescriptor(
  name: string,
  namespace: string | undefined,
  preferredType: ToolKind | undefined,
  descriptors: Map<string, ToolDescriptor>,
  currentOnly: boolean,
): ToolDescriptor {
  const candidates = [...descriptors.values()].filter((descriptor) => {
    if (currentOnly && !descriptor.current) {
      return false
    }
    if (descriptor.name !== name) {
      return false
    }
    if (namespace !== undefined && descriptor.namespace !== namespace) {
      return false
    }
    return preferredType === undefined || descriptor.type === preferredType
  })
  if (candidates.length === 0) {
    failResponsesBridge('unsupported_tool_choice', `Tool choice ${namespace ? `${namespace}::` : ''}${name} is not declared.`)
  }
  if (candidates.length > 1) {
    failResponsesBridge('unsupported_namespace', `Tool choice ${name} is ambiguous without a namespace.`)
  }
  return candidates[0]!
}

function resolveToolChoiceDescriptor(
  name: string,
  namespace: string | undefined,
  type: ToolKind,
  descriptors: Map<string, ToolDescriptor>,
  allowApplyPatchGrammar: boolean,
): ToolDescriptor {
  if (type !== 'function' || name !== 'apply_patch' || !allowApplyPatchGrammar) {
    return resolveToolDescriptor(name, namespace, type, descriptors, true)
  }

  const declaredFunction = [...descriptors.values()].some(descriptor =>
    descriptor.current
    && descriptor.type === 'function'
    && descriptor.name === name
    && (namespace === undefined || descriptor.namespace === namespace),
  )
  return resolveToolDescriptor(
    name,
    namespace,
    declaredFunction ? 'function' : 'custom',
    descriptors,
    true,
  )
}

export function translateToolChoice(
  choice: ResponsesPayload['tool_choice'],
  descriptors: Map<string, ToolDescriptor>,
  aliases: AliasRegistry,
  allowApplyPatchGrammar: boolean,
): { choice?: ConversationToolChoice, allowedKeys?: Set<string> } {
  if (choice === undefined || choice === null) {
    return {}
  }
  if (typeof choice === 'string') {
    if (choice === 'none' || choice === 'auto' || choice === 'required') {
      return { choice: { type: choice } }
    }
    failResponsesBridge('unsupported_tool_choice', `Tool choice ${choice} is not supported.`)
  }
  if (!isRecord(choice)) {
    failResponsesBridge('unsupported_tool_choice', 'tool_choice must be a supported string or object.')
  }
  assertKnownKeys(choice, TOOL_CHOICE_KEYS, 'tool_choice')
  const type = requiredString(choice.type, 'tool_choice.type')
  if (type === 'function' || type === 'custom') {
    assertKnownKeys(choice, ALLOWED_TOOL_KEYS, 'tool_choice')
    const name = requiredString(choice.name, 'tool_choice.name')
    const namespace = optionalString(choice.namespace, 'tool_choice.namespace')
    const descriptor = resolveToolChoiceDescriptor(name, namespace, type, descriptors, allowApplyPatchGrammar)
    return { choice: { type: 'tool', name: aliases.aliasFor(descriptor.key) } }
  }
  if (type === 'allowed_tools') {
    assertKnownKeys(choice, new Set(['type', 'mode', 'tools']), 'tool_choice')
    const mode = requiredString(choice.mode, 'tool_choice.mode')
    if (mode !== 'auto' && mode !== 'required') {
      failResponsesBridge('unsupported_tool_choice', 'allowed_tools.mode must be auto or required.')
    }
    if (!Array.isArray(choice.tools) || choice.tools.length === 0) {
      failResponsesBridge('unsupported_tool_choice', 'allowed_tools.tools must contain at least one function or custom tool.')
    }
    const allowedKeys = new Set<string>()
    for (const [index, rawAllowed] of choice.tools.entries()) {
      if (!isRecord(rawAllowed)) {
        failResponsesBridge('unsupported_tool_choice', `tool_choice.tools[${index}] must be an object.`)
      }
      assertKnownKeys(rawAllowed, ALLOWED_TOOL_KEYS, `tool_choice.tools[${index}]`)
      const allowedType = requiredString(rawAllowed.type, `tool_choice.tools[${index}].type`)
      if (allowedType !== 'function' && allowedType !== 'custom') {
        failResponsesBridge('unsupported_tool_choice', `allowed_tools cannot select hosted tool type ${allowedType}.`)
      }
      const allowedName = requiredString(rawAllowed.name, `tool_choice.tools[${index}].name`)
      const allowedNamespace = optionalString(rawAllowed.namespace, `tool_choice.tools[${index}].namespace`)
      const descriptor = resolveToolChoiceDescriptor(
        allowedName,
        allowedNamespace,
        allowedType,
        descriptors,
        allowApplyPatchGrammar,
      )
      allowedKeys.add(descriptor.key)
    }
    return { choice: { type: mode }, allowedKeys }
  }
  if (type === 'apply_patch') {
    assertKnownKeys(choice, new Set(['type']), 'tool_choice')
    if (!allowApplyPatchGrammar) {
      failResponsesBridge('unsupported_tool_choice', 'tool_choice.apply_patch requires the function apply_patch shim.')
    }
    const descriptor = resolveToolDescriptor('apply_patch', undefined, 'custom', descriptors, true)
    return { choice: { type: 'tool', name: aliases.aliasFor(descriptor.key) } }
  }
  failResponsesBridge('unsupported_tool_choice', `Hosted tool choice ${type} cannot be represented by Chat Completions.`)
}

export function toConversationTools(
  ordered: Array<ToolDescriptor>,
  aliases: AliasRegistry,
  allowedKeys?: Set<string>,
): Array<ConversationTool> {
  return ordered
    .filter(descriptor => !allowedKeys || allowedKeys.has(descriptor.key))
    .map(descriptor => ({
      name: aliases.aliasFor(descriptor.key),
      ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
      inputSchema: descriptor.parameters,
    }))
}

export function applyStrictToPlan(
  plan: CapiExecutionPlan,
  descriptors: Array<ToolDescriptor>,
  aliases: AliasRegistry,
): void {
  const strictByAlias = new Map<string, boolean>()
  for (const descriptor of descriptors) {
    if (descriptor.strict !== undefined) {
      strictByAlias.set(aliases.aliasFor(descriptor.key), descriptor.strict)
    }
  }
  const patchTools = (tools: Array<CapiToolWithStrict> | null | undefined): Array<CapiToolWithStrict> | null | undefined => {
    if (!tools) {
      return tools
    }
    return tools.map((tool) => {
      const strict = strictByAlias.get(tool.function.name)
      return strict === undefined
        ? tool
        : { ...tool, function: { ...tool.function, strict } }
    })
  }
  plan.payload.tools = patchTools(plan.payload.tools)
  plan.tokenCountPayload.tools = patchTools(plan.tokenCountPayload.tools)
}
