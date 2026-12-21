/**
 * Structural whitespace is a broken-model signal; whitespace inside a JSON
 * string is content. A bash/edit/write tool call routinely carries deeper
 * indentation (code, YAML, ASCII tables) than any legitimate structural
 * padding, so the two get separate limits.
 */
export const MAX_STRUCTURAL_WHITESPACE = 20
export const MAX_STRING_WHITESPACE = 256

export interface WhitespaceRunState {
  consecutiveWhitespaceCount: number
  /** Inside a JSON string literal, where whitespace is preserved content. */
  inString: boolean
  /** The previous character was a backslash inside the string. */
  escaped: boolean
}

export class FunctionCallArgumentsValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FunctionCallArgumentsValidationError'
  }
}

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\r' || char === '\n' || char === '\t'
}

/**
 * Advance the JSON string-escape state over one arguments delta.
 * Returns true once the run exceeds the limit that applies to its context.
 */
export function updateWhitespaceRunState(
  state: WhitespaceRunState,
  chunk: string,
): boolean {
  let count = state.consecutiveWhitespaceCount
  let inString = state.inString
  let escaped = state.escaped

  for (const char of chunk) {
    if (!inString) {
      if (char === '"') {
        inString = true
        count = 0
        continue
      }
      if (isWhitespace(char)) {
        count += 1
        if (count > MAX_STRUCTURAL_WHITESPACE) {
          Object.assign(state, { consecutiveWhitespaceCount: count, inString, escaped })
          return true
        }
        continue
      }
      count = 0
      continue
    }

    if (escaped) {
      escaped = false
      count = 0
      continue
    }
    if (char === '\\') {
      escaped = true
      count = 0
      continue
    }
    if (char === '"') {
      inString = false
      count = 0
      continue
    }
    if (isWhitespace(char)) {
      count += 1
      if (count > MAX_STRING_WHITESPACE) {
        Object.assign(state, { consecutiveWhitespaceCount: count, inString, escaped })
        return true
      }
      continue
    }
    count = 0
  }

  state.consecutiveWhitespaceCount = count
  state.inString = inString
  state.escaped = escaped
  return false
}
