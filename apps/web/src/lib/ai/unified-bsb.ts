import { hasCurrentDirectAccess, readDocVersion } from '@/lib/bsb/drive';
import { isOkfV02, isPublishable, isSameInstant, normalizePrincipal } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';

export async function rehydrateBsbReference(
  admin: SupabaseClient,
  sourceId: string,
  factId: string,
  email: string
): Promise<{
  text: string;
  source: { id: string; sourceId: string; sourceName: string; exactQuote: string; context: 'bsb' };
} | null> {
  const principal = normalizePrincipal(email);
  const { data: row, error } = await admin
    .from('bsb_okf_sources')
    .select('*')
    .eq('id', sourceId)
    .eq('tenant_key', 'sn-group')
    .eq('decision', 'approved')
    .is('revoked_at', null)
    .maybeSingle();
  if (
    error ||
    !row ||
    !Array.isArray(row.allowed_principals) ||
    !row.allowed_principals.includes(principal) ||
    !isPublishable(row) ||
    !isOkfV02(row.okf)
  )
    return null;
  const fact = row.okf.facts.find((item: { id: string }) => item.id === factId);
  if (!fact) return null;
  try {
    const [version, access] = await Promise.all([
      readDocVersion(row.drive_file_id),
      hasCurrentDirectAccess(row.drive_file_id, principal),
    ]);
    if (!isSameInstant(version, row.source_modified_at) || !access) return null;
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
  };
}
