import type { AnthropicDocumentBlock } from '~/types/anthropic'

/** Trimmed text of a `content`-source document part, or undefined when it carries none. */
function documentPartText(part: unknown): string | undefined {
  if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
    return part.text.trim() || undefined
  }
  return undefined
}

/** A short reference identifying a non-text document source, or '' when none is available. */
function documentSourceRef(source: AnthropicDocumentBlock['source']): string {
  if ('url' in source && typeof source.url === 'string') {
    return `: ${source.url}`
  }
  if ('file_id' in source && typeof source.file_id === 'string') {
    return `: ${source.file_id}`
  }
  if ('media_type' in source && typeof source.media_type === 'string') {
    return `: ${source.media_type}`
  }
  return ''
}

/** `[document]` with the trimmed text inlined, or a bare token when the text is blank. */
function formatDocumentText(text: string): string {
  const trimmed = text.trim()
  return trimmed ? `[document]\n${trimmed}` : '[document]'
}

/**
 * Flatten an Anthropic `document` content block to plain text for translation
 * paths that cannot carry an attachment (Chat Completions, and the native
 * mixed-search-result flatten path). Text and content sources inline their
 * text; file/url/base64 sources have no text to inline, so they degrade to a
 * reference-labelled placeholder (mirroring `[image omitted: <media_type>]`)
 * rather than a content-free token. Anthropic allows `document` blocks inside
 * `tool_result.content` alongside `text`, `image`, and `search_result`.
 */
export function formatDocumentBlock(block: AnthropicDocumentBlock): string {
  const source = block.source

  if (source.type === 'text' && typeof source.data === 'string') {
    return formatDocumentText(source.data)
  }

  if (source.type === 'content') {
    if (typeof source.content === 'string') {
      return formatDocumentText(source.content)
    }

    if (Array.isArray(source.content)) {
      const parts: Array<string> = []
      for (const part of source.content) {
        const text = documentPartText(part)
        if (text) {
          parts.push(text)
        }
      }
      return parts.length ? `[document]\n${parts.join('\n')}` : '[document]'
    }
  }

  return `[document${documentSourceRef(source)}]`
}
