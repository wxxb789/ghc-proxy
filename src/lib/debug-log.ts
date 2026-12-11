import consola, { LogLevels } from 'consola'

export interface DebugJsonOptions {
  /** Indentation passed to `JSON.stringify`. */
  space?: number
  /** Keep only the last N characters of the serialized value. */
  tail?: number
}

/**
 * Log a value as JSON only when debug output is enabled.
 *
 * `consola.debug(...)` evaluates its arguments before checking the level, so a
 * direct `JSON.stringify(value)` on a streaming path allocates and serializes
 * every chunk even in production. Callers pass the value, not its JSON.
 */
export function debugJson(
  label: string,
  value: unknown,
  options?: DebugJsonOptions,
): void {
  if (consola.level < LogLevels.debug) {
    return
  }
  let json = JSON.stringify(value, null, options?.space) ?? String(value)
  if (options?.tail !== undefined) {
    json = json.slice(-options.tail)
  }
  consola.debug(label, json)
}
