/** Re-checks a stored v1 note reference (source id and fact id) on reload; v1 turns only. */
import { readDocVersion } from '@/lib/bsb/drive';
import { isOkfV02, isPublishable, isSameInstant } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';

export async function rehydrateBsbReference(
  admin: SupabaseClient,
  sourceId: string,
  factId: string
): Promise<{
  text: string;
  source: { id: string; sourceId: string; sourceName: string; exactQuote: string; context: 'bsb' };
  /** The exact snapshot shown, for the reload's final per-answer verdict (R2-3). */
  snapshot: { sourceId: string; revision: number; version: string };
} | null> {
  const { data: row, error } = await admin
    .from('bsb_okf_sources')
    .select('*')
    .eq('id', sourceId)
    .eq('tenant_key', 'sn-group')
    .eq('decision', 'approved')
    .is('revoked_at', null)
    .maybeSingle();
  if (error || !row || !isPublishable(row) || !isOkfV02(row.okf)) return null;
  const fact = row.okf.facts.find((item: { id: string }) => item.id === factId);
  if (!fact) return null;
  try {
    const version = await readDocVersion(row.drive_file_id);
    if (!isSameInstant(version, row.source_modified_at)) return null;
  } catch {
    return null;
  }
  return {
    text: `The approved note states: “${fact.exactQuote}”`,
    source: {
      id: `bsb-${sourceId}`,
      sourceId,
      sourceName: row.title,
      exactQuote: fact.exactQuote,
      context: 'bsb',
    },
    snapshot: {
      sourceId,
      revision: Number(row.content_revision),
      version: String(row.source_modified_at),
    },
  };
}
