/** True for a parsed JSON object body; false for `null` (unparseable), arrays, and primitives. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
