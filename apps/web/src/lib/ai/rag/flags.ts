import 'server-only';

/**
 * Server switches for the unified assistant, read per request so a redeploy-free env change
 * takes effect on the next request.
 */

export type UnifiedRagPipeline = 'v1' | 'v2';

/**
 * D19: `UNIFIED_RAG_PIPELINE=v2` serves the streaming v2 handler. Anything else, unset included,
 * serves v1, so PR4 ships dark until PR5 flips the default. PR6 follows the flip immediately and
 * deletes v1 and this flag; after that, rollback is a revert or a Vercel rollback, not a flag.
 */
export function unifiedRagPipeline(): UnifiedRagPipeline {
  return process.env.UNIFIED_RAG_PIPELINE?.trim() === 'v2' ? 'v2' : 'v1';
}

/**
 * Kill switch for meeting-note (BSB) generation: `AI_BSB_GENERATION_DISABLED=true` keeps every
 * meeting note out of answers. It is read by `resolveRetrievalScope`, the one place a turn's BSB
 * access is decided, so v2 then answers from knowledge documents and reflections only, with no
 * path to v1. v2 reload uses the same scope, so stored answers that used notes show the
 * redaction notice while it is on. The v1 BSB paths also read it until PR6 deletes them; nothing
 * here depends on v1.
 */
export function isBsbGenerationDisabled(): boolean {
  return process.env.AI_BSB_GENERATION_DISABLED?.trim() === 'true';
}
