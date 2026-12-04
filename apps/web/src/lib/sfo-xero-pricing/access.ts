import { createSupabaseAdminClient, createSupabaseServerClient } from '@/lib/supabase/server';
import { FIXTURE_TENANT_ID } from './fixture-source';

export type SfoPricingContext =
  | {
      ok: true;
      admin: ReturnType<typeof createSupabaseAdminClient>;
      tenantId: string;
      sourceKind: 'fixture' | 'xero';
      userId: string;
    }
  | { ok: false; status: 401 | 403 | 500; error: string };

/** Recheck the current database user on every page/API read; auth claims may be stale. */
export async function getSfoPricingLookupContext(): Promise<SfoPricingContext> {
  const session = await createSupabaseServerClient();
  const { data: auth, error: authError } = await session.auth.getUser();
  if (authError || !auth.user) return { ok: false, status: 401, error: 'Unauthorized' };

  const admin = createSupabaseAdminClient();
  const { data: user, error } = await admin
    .from('users')
    .select('role, status')
    .eq('id', auth.user.id)
    .is('deleted_at', null)
    .maybeSingle();
  if (error) return { ok: false, status: 500, error: 'Failed to check access' };
  if (user?.role !== 'super_admin' || user.status !== 'active') {
    return { ok: false, status: 403, error: 'Forbidden' };
  }

  // The lookup's tenant is chosen server-side; the browser never supplies it.
  const { data: live, error: sourceError } = await admin
    .from('sfo_xero_sources')
    .select('tenant_id')
    .eq('source_kind', 'xero')
    .eq('enabled', true)
    .not('last_successful_sync_at', 'is', null)
    .maybeSingle();
  if (sourceError) return { ok: false, status: 500, error: 'Failed to check access' };
  return live?.tenant_id
    ? { ok: true, admin, tenantId: live.tenant_id, sourceKind: 'xero', userId: auth.user.id }
    : { ok: true, admin, tenantId: FIXTURE_TENANT_ID, sourceKind: 'fixture', userId: auth.user.id };
}
