import { uhpClientImportCheckSchema } from '@/lib/schemas/uhp.schema';
import { classifyUhpImportRows } from '@/lib/uhp-import';
import { type NextRequest, NextResponse } from 'next/server';
import { canWriteUhp, loadUhpClientContacts, requireUhpModule } from '../../../_lib';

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

  const existing = await loadUhpClientContacts(auth.context.admin);
  if (!existing) {
    return NextResponse.json({ error: 'Failed to check for duplicates' }, { status: 500 });
  }
  return NextResponse.json({ data: classifyUhpImportRows(parsed.data.rows, existing) });
}
