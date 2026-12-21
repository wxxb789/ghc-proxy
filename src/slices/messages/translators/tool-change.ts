import type { AnthropicSystemContentBlock, AnthropicToolRemovalBlock } from '~/types/anthropic'

import { TranslationFailure } from '~/core/translation/issue'
import { assertNever } from '~/util/assert-never'

function toolRemovalLabel(block: AnthropicToolRemovalBlock): string {
  const { tool } = block
  if (tool.server_name && tool.name) {
    return `${tool.server_name}/${tool.name}`
  }
  if (tool.name) {
    return tool.name
  }
  if (tool.server_name) {
    return tool.server_name
  }
  return 'unknown tool'
}

/**
 * Text form of a mid-conversation system block for carriers that cannot
 * represent tool availability changes.
 *
 * - `text` passes through.
 * - `tool_removal` becomes `[tool removed: <name>]`: the tool stays declared in
 *   the translated request, so the text is the only available approximation.
 * - `tool_addition` becomes nothing for a reference-only block: the referenced
 *   tool must already be declared in `tools`, and translated paths ignore
 *   `defer_loading`, so it is a no-op rather than a loss. A block that defines
 *   the tool inline (`definition`) cannot be represented at all — throw rather
 *   than silently drop the definition.
 */
export function systemContentBlockText(
  block: AnthropicSystemContentBlock,
): string | undefined {
  switch (block.type) {
    case 'text':
      return block.text
    case 'tool_addition':
      if (block.definition) {
        throw new TranslationFailure(
          'A mid-conversation tool definition cannot be translated; declare the tool in `tools` instead.',
          { status: 400, kind: 'unsupported_tool_addition_definition' },
        )
      }
      return undefined
    case 'tool_removal':
      return `[tool removed: ${toolRemovalLabel(block)}]`
    default:
      return assertNever(block)
  }
}
