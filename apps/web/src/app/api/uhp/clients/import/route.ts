import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { logActivity } from '@/lib/audit';
import { type UhpClientImportInput, uhpClientImportSchema } from '@/lib/schemas/uhp.schema';
import type { UhpClientContact } from '@/lib/uhp';
import {
  type UhpFillBlankField,
  type UhpImportRowClassification,
  buildUhpFillBlankPatch,
  classifyUhpImportRows,
} from '@/lib/uhp-import';
import { type NextRequest, NextResponse } from 'next/server';
import { type UhpAuthedContext, canWriteUhp, requireUhpModule } from '../../_lib';

export const runtime = 'nodejs';

type ImportRow = UhpClientImportInput['rows'][number];
type ConflictReason =
  | 'existing_match'
  | 'name_match_unconfirmed'
  | 'batch_duplicate'
  | 'target_missing'
  | 'target_not_matched';
type Conflict = { clientKey: string; reason: ConflictReason; matches: Array<UhpClientContact> };
type RowRef = { clientKey: string; id: string };
type Updated = RowRef & {
  filledFields: Array<UhpFillBlankField>;
  keptExisting: Array<UhpFillBlankField>;
};
type PlannedUpdate = { row: ImportRow; target: UhpClientContact };

const FAILED = 'Failed to import clients';

function createConflictReason(
  row: ImportRow,
  classification: UhpImportRowClassification
): ConflictReason | null {
  if (classification.strength === 'strong') return 'existing_match';
  if (classification.strength === 'name' && !row.confirmNameMatch) return 'name_match_unconfirmed';
  // Only create and update rows are classified, so an earlier match is always being saved.
  if (classification.batchDuplicateOf !== null) return 'batch_duplicate';
  return null;
}

/**
 * Fills each blank field with a guard that the stored value is still the blank value read,
 * so a concurrent edit is never overwritten. Returns the fields actually written.
 */
async function fillBlankFields(
  context: UhpAuthedContext,
  target: UhpClientContact,
  patch: { phone?: string; email?: string },
  fields: Array<UhpFillBlankField>
): Promise<{ ok: true; filled: Array<UhpFillBlankField> } | { ok: false }> {
  const filled: Array<UhpFillBlankField> = [];
  for (const field of fields) {
    const value = patch[field];
    if (value === undefined) continue;
    const changes =
      field === 'phone'
        ? { phone: value, updated_by: context.userId }
        : { email: value, updated_by: context.userId };
    const query = context.admin
      .from('uhp_clients')
      .update(changes)
      .eq('id', target.id)
      .is('deleted_at', null);
    const stored = target[field];
    const { data, error } = await (stored === null
      ? query.is(field, null)
      : query.eq(field, stored)
    ).select('id');
    if (error) {
      console.error('Failed to update UHP client during import:', error.message);
      return { ok: false };
    }
    if (data?.length) filled.push(field);
  }
  return { ok: true, filled };
}

export async function POST(request: NextRequest) {
  const auth = await requireUhpModule('client_tracker');
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!canWriteUhp(auth.context)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  const limited = await enforceRateLimit(RATE_LIMITS.bulkImports, auth.context.userId);
  if (limited) return limited;

  const parsed = uhpClientImportSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid import', details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { admin, userId } = auth.context;
  const { batchId, importSource, defaults, rows } = parsed.data;

  // 1. Rows this batch already saved (including undone ones) are never processed again.
  const { data: prior, error: priorError } = await admin
    .from('uhp_clients')
    .select('id, import_row_key')
    .eq('import_batch_id', batchId);
  if (priorError) {
    console.error('Failed to load UHP import batch:', priorError.message);
    return NextResponse.json({ error: FAILED }, { status: 500 });
  }
  const priorIdByKey = new Map<string, string>();
  for (const client of prior ?? []) {
    if (client.import_row_key) priorIdByKey.set(client.import_row_key, client.id);
  }
  const alreadyImported: Array<RowRef> = [];
  const pending: Array<ImportRow> = [];
  for (const row of rows) {
    const id = priorIdByKey.get(row.clientKey);
    if (id) alreadyImported.push({ clientKey: row.clientKey, id });
    else pending.push(row);
  }
  const active = pending.filter((row) => row.action !== 'skip');
  const skipped = pending.length - active.length;

  // 2. Classify the rows being saved against live clients, loaded once.
  let classifications: Array<UhpImportRowClassification> = [];
  const liveById = new Map<string, UhpClientContact>();
  if (active.length) {
    const { data, error } = await admin
      .from('uhp_clients')
      .select('id, name, email, phone')
      .is('deleted_at', null)
      .limit(10000);
    if (error) {
      console.error('Failed to load UHP clients for import:', error.message);
      return NextResponse.json({ error: FAILED }, { status: 500 });
    }
    const existing: Array<UhpClientContact> = data ?? [];
    for (const client of existing) liveById.set(client.id, client);
    classifications = classifyUhpImportRows(active, existing);
  }

  // 3–4. Decide each create and update row.
  const conflicts: Array<Conflict> = [];
  const toCreate: Array<ImportRow> = [];
  const toUpdate: Array<PlannedUpdate> = [];
  active.forEach((row, index) => {
    const classification = classifications[index] as UhpImportRowClassification;
    const conflict = (reason: ConflictReason) =>
      conflicts.push({ clientKey: row.clientKey, reason, matches: classification.matches });
    if (row.action === 'create') {
      const reason = createConflictReason(row, classification);
      if (reason) conflict(reason);
      else toCreate.push(row);
      return;
    }
    const target = row.targetClientId ? liveById.get(row.targetClientId) : undefined;
    if (!target) conflict('target_missing');
    else if (!classification.matches.some((match) => match.id === target.id)) {
      conflict('target_not_matched');
    } else toUpdate.push({ row, target });
  });

  const updated: Array<Updated> = [];
  const unchanged: Array<RowRef> = [];
  const updateResults = await Promise.all(
    toUpdate.map(async (planned) => {
      const { patch, filledFields, keptExisting } = buildUhpFillBlankPatch(
        planned.target,
        planned.row
      );
      const result = filledFields.length
        ? await fillBlankFields(auth.context, planned.target, patch, filledFields)
        : { ok: true as const, filled: [] };
      return { planned, keptExisting, result };
    })
  );
  for (const { planned, keptExisting, result } of updateResults) {
    if (!result.ok) return NextResponse.json({ error: FAILED }, { status: 500 });
    const ref = { clientKey: planned.row.clientKey, id: planned.target.id };
    if (result.filled.length) updated.push({ ...ref, filledFields: result.filled, keptExisting });
    else unchanged.push(ref);
  }

  // 5. One insert for every clean create row.
  const created: Array<RowRef> = [];
  if (toCreate.length) {
    const { data, error } = await admin
      .from('uhp_clients')
      .insert(
        toCreate.map((row) => ({
          name: row.name,
          email: row.email ?? null,
          phone: row.phone ?? null,
          status: defaults.status,
          client_type: defaults.clientType,
          lead_owner: defaults.leadOwner ?? null,
          source_name: defaults.sourceName ?? null,
          interest_state: 'unknown',
          created_by: userId,
          updated_by: userId,
          import_batch_id: batchId,
          import_source: importSource,
          import_row_key: row.clientKey,
        }))
      )
      .select('id, import_row_key');
    if (error) {
      if (error.code === '23505') {
        return NextResponse.json(
          { error: 'This import is already being saved. Refresh and try again.' },
          { status: 409 }
        );
      }
      console.error('Failed to insert imported UHP clients:', error.message);
      return NextResponse.json({ error: FAILED }, { status: 500 });
    }
    const idByKey = new Map((data ?? []).map((client) => [client.import_row_key, client.id]));
    for (const row of toCreate) {
      const id = idByKey.get(row.clientKey);
      if (id) created.push({ clientKey: row.clientKey, id });
    }
  }

  // 6. Created clients count as reached out today; updated ones do not.
  let outreachLogged = defaults.logInitialOutreach;
  if (defaults.logInitialOutreach && created.length) {
    const { error } = await admin.from('uhp_client_activities').insert(
      created.map(({ id }) => ({
        client_id: id,
        activity_type: 'Interaction',
        direction: 'outbound',
        channel: null,
        title: 'Initial outreach',
        status: 'Complete',
        created_by: userId,
        updated_by: userId,
      }))
    );
    if (error) {
      console.error('Failed to log UHP initial outreach for import:', error.message);
      outreachLogged = false;
    }
  }

  // 7. Audit counts and field names only, never contact details.
  void logActivity(admin, {
    userId,
    action: 'import_uhp_clients',
    tableName: 'uhp_clients',
    recordId: batchId,
    metadata: {
      importSource,
      requested: rows.length,
      created: created.length,
      updated: updated.length,
      unchanged: unchanged.length,
      skipped,
      conflicts: conflicts.length,
      alreadyImported: alreadyImported.length,
      logInitialOutreach: defaults.logInitialOutreach,
    },
  });
  for (const { id } of created) {
    void logActivity(admin, {
      userId,
      action: 'create_uhp_client',
      tableName: 'uhp_clients',
      recordId: id,
      metadata: { importBatchId: batchId },
    });
  }
  for (const { id, filledFields } of updated) {
    void logActivity(admin, {
      userId,
      action: 'update_uhp_client',
      tableName: 'uhp_clients',
      recordId: id,
      metadata: { importBatchId: batchId, filledFields },
    });
  }

  const status = conflicts.length ? 207 : created.length ? 201 : 200;
  return NextResponse.json(
    {
      data: {
        batchId,
        created,
        updated,
        unchanged,
        skipped,
        alreadyImported,
        conflicts,
        outreachLogged,
      },
    },
    { status }
  );
}
