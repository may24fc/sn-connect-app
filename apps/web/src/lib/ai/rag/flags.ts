import 'server-only';

/**
 * Server switches for the unified assistant, read per request so a redeploy-free env change
 * takes effect on the next request. (`UNIFIED_RAG_PIPELINE` is gone: PR6 deleted v1, so the
 * pipeline has no flag and rollback is a revert or a Vercel rollback.)
 */

/**
 * Kill switch for meeting-note (BSB) generation: `AI_BSB_GENERATION_DISABLED=true` keeps every
 * meeting note out of answers. It is read by `resolveRetrievalScope`, the one place a turn's BSB
 * access is decided, so the assistant then answers from knowledge documents and reflections only.
 * Reload uses the same scope, so stored answers that used notes show the redaction notice while
 * it is on.
 */
export function isBsbGenerationDisabled(): boolean {
  return process.env.AI_BSB_GENERATION_DISABLED?.trim() === 'true';
}
