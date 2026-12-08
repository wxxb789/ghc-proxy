import type { TranslationContext } from '~/translator/anthropic/translation-policy'

import { TranslationFailure } from '~/translator/anthropic/translation-issue'

export type RecordValue = Record<string, unknown>
export type ToolKind = 'function' | 'custom'

export const SIMPLE_FORMAT_KEYS = new Set(['type'])

export interface ToolDescriptor {
  key: string
  type: ToolKind
  name: string
  namespace?: string
  description?: string
  parameters: Record<string, unknown>
  strict?: boolean
  current: boolean
}

export function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function failResponsesBridge(kind: string, message: string): never {
  throw new TranslationFailure(message, { status: 400, kind })
}

export function assertKnownKeys(value: unknown, keys: Set<string>, path: string): void {
  if (!isRecord(value)) {
    failResponsesBridge('unsupported_responses_field', `${path} must be an object.`)
  }
  for (const [key, nested] of Object.entries(value)) {
    if (!keys.has(key) && nested !== null && nested !== undefined) {
      failResponsesBridge('unsupported_responses_field', `${path}.${key} is not supported by the Responses-to-Chat bridge.`)
    }
  }
}

export function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string' || value.length === 0) {
    failResponsesBridge('invalid_responses_field', `${path} must be a non-empty string when provided.`)
  }
  return value
}

export function requiredString(value: unknown, path: string): string {
  const result = optionalString(value, path)
  if (!result) {
    failResponsesBridge('invalid_responses_field', `${path} is required.`)
  }
  return result
}

export function requiredText(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    failResponsesBridge('invalid_responses_field', `${path} must be a string.`)
  }
  return value
}

export function recordBridgeIssue(
  context: TranslationContext,
  kind: string,
  message: string,
): void {
  context.record({ kind, severity: 'warning', message })
}

export function toolKey(type: ToolKind, name: string, namespace?: string): string {
  return `${type}\u0000${namespace ?? ''}\u0000${name}`
}
