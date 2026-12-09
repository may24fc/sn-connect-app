import { uhpClientImportCheckSchema } from '@/lib/schemas/uhp.schema';
import type { UhpClientContact } from '@/lib/uhp';
import { classifyUhpImportRows } from '@/lib/uhp-import';
import { type NextRequest, NextResponse } from 'next/server';
import { canWriteUhp, requireUhpModule } from '../../../_lib';

export const runtime = 'nodejs';

/** Previews duplicate matches for import rows. Writes nothing. */
export async function POST(request: NextRequest) {
  const auth = await requireUhpModule('client_tracker');
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!canWriteUhp(auth.context)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const parsed = uhpClientImportCheckSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid import', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  // Phone formats vary in migrated data, so matching happens in app code, as in POST /clients.
  const { data, error } = await auth.context.admin
    .from('uhp_clients')
    .select('id, name, email, phone')
    .is('deleted_at', null)
    .limit(10000);
  if (error) {
    console.error('Failed to load UHP clients for import check:', error.message);
    return NextResponse.json({ error: 'Failed to check for duplicates' }, { status: 500 });
  }
  const existing: Array<UhpClientContact> = data ?? [];
  return NextResponse.json({ data: classifyUhpImportRows(parsed.data.rows, existing) });
}
