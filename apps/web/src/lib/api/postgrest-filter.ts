/**
 * Helpers for building PostgREST logic-tree filter strings (for example the
 * argument to supabase-js `.or()`) from untrusted values.
 *
 * `.or()` takes raw PostgREST syntax, so interpolating a user value such as
 * `a,id.neq.0` or `x)` directly would add or break filter conditions. PostgREST
 * treats a double-quoted value as a literal, with `\` escaping `"` and `\`:
 * https://docs.postgrest.org/en/stable/references/api/url_grammar.html#reserved-characters
 */

/** Wraps a value as a quoted PostgREST literal so reserved characters cannot change the filter. */
export function quotePostgrestValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Builds a case-insensitive "contains" filter across columns for `.or()`.
 * Column names must be trusted constants; only `term` is escaped.
 */
export function buildIlikeAnyFilter(columns: ReadonlyArray<string>, term: string): string {
  const pattern = quotePostgrestValue(`%${term}%`);
  return columns.map((column) => `${column}.ilike.${pattern}`).join(',');
}
