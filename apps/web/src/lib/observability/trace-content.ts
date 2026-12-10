/**
 * Server-only switch for recording content (questions, retrieved text, prompts, answers) on
 * LangWatch trace spans. Traces leave the database's RLS, so spans record metadata only
 * (ids, counts, lengths, scores) unless this is explicitly turned on.
 *
 * Only the exact value `true` enables it; `1`, `TRUE` and anything else stay off. It is read on
 * every call, never at module load. With it on, admin-only knowledge text is readable by anyone
 * with access to the LangWatch project.
 */
export function isTraceContentEnabled(): boolean {
  return process.env.LANGWATCH_CAPTURE_CONTENT === 'true';
}
