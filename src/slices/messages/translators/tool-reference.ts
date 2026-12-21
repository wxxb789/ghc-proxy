import type { AnthropicToolReferenceBlock } from '~/types/anthropic'

/**
 * Flatten a `tool_reference` block (emitted by Claude Code's deferred-tool
 * loading) to plain text for translation paths that cannot carry the block
 * structure. The referenced tool must already be declared in the request's
 * `tools`, so the note names it without claiming the definition is missing.
 * Only reachable when `acceptToolReference` is enabled.
 */
export function formatToolReferenceBlock(block: AnthropicToolReferenceBlock): string {
  return `[tool reference: ${block.tool_name}]`
}
