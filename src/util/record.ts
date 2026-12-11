/**
 * A plain JSON-style object: non-null, and not an array.
 *
 * Every translator that walks an untrusted payload needs this test; one
 * definition keeps the `Date`/array edge cases from drifting between copies.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
