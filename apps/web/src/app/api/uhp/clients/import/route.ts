import { RATE_LIMITS, enforceRateLimit } from '@/lib/api/rate-limit';
import { logActivity } from '@/lib/audit';
import { type UhpClientImportInput, uhpClientImportSchema } from '@/lib/schemas/uhp.schema';
import type { UhpClientContact } from '@/lib/uhp';
import {
  type UhpFillBlankField,
  type UhpImportRowClassification,
  buildUhpFillBlankPatch,
  classifyUhpImportRows,
  uhpImportRowsShareKey,
} from '@/lib/uhp-import';
import { type NextRequest, NextResponse } from 'next/server';
import {
  type UhpAuthedContext,
  canWriteUhp,
  loadUhpClientContacts,
  requireUhpModule,
} from '../../_lib';

export const runtime = 'nodejs';

type ImportRow = UhpClientImportInput['rows'][number];
type ImportDefaults = UhpClientImportInput['defaults'];
type ConflictReason =
  | 'existing_match'
  | 'name_match_unconfirmed'
  | 'batch_duplicate'
  | 'target_missing'
  | 'target_not_matched'
  | 'update_failed';
type Conflict = { clientKey: string; reason: ConflictReason; matches: Array<UhpClientContact> };
type RowRef = { clientKey: string; id: string };
type Updated = RowRef & {
  filledFields: Array<UhpFillBlankField>;
  keptExisting: Array<UhpFillBlankField>;
};
type PlannedUpdate = {
  row: ImportRow;
  target: UhpClientContact;
  matches: Array<UhpClientContact>;
};

const FAILED = 'Failed to import clients';

type Plan = {
  conflicts: Array<Conflict>;
  toCreate: Array<ImportRow>;
  toUpdate: Array<PlannedUpdate>;
};

/**
 * Decides each create and update row. Update rows are judged first, because a create row is
 * a batch duplicate only of an earlier update that will run or an earlier accepted create.
 */
function planImport(
  active: Array<ImportRow>,
  classifications: Array<UhpImportRowClassification>,
  liveById: Map<string, UhpClientContact>
): Plan {
  const conflicts: Array<Conflict> = [];
  const toCreate: Array<ImportRow> = [];
  const toUpdate: Array<PlannedUpdate> = [];
  const eligible = new Set<number>();

  active.forEach((row, index) => {
    if (row.action !== 'update') return;
    const { matches } = classifications[index] as UhpImportRowClassification;
    const target = row.targetClientId ? liveById.get(row.targetClientId) : undefined;
    if (!target) {
      conflicts.push({ clientKey: row.clientKey, reason: 'target_missing', matches });
    } else if (!matches.some((match) => match.id === target.id)) {
      conflicts.push({ clientKey: row.clientKey, reason: 'target_not_matched', matches });
    } else {
      eligible.add(index);
      toUpdate.push({ row, target, matches });
    }
  });

  active.forEach((row, index) => {
    if (row.action !== 'create') return;
    const { strength, matches } = classifications[index] as UhpImportRowClassification;
    let reason: ConflictReason | null = null;
    if (strength === 'strong') reason = 'existing_match';
    else if (strength === 'name' && !row.confirmNameMatch) reason = 'name_match_unconfirmed';
    else if (
      active.some(
        (earlier, earlierIndex) =>
          earlierIndex < index && eligible.has(earlierIndex) && uhpImportRowsShareKey(row, earlier)
      )
    ) {
      reason = 'batch_duplicate';
    }
    if (reason) conflicts.push({ clientKey: row.clientKey, reason, matches });
    else {
      eligible.add(index);
      toCreate.push(row);
    }
  });

  return { conflicts, toCreate, toUpdate };
}

/**
 * Fills each blank field with a guard that the stored value is still the blank value read,
 * so a concurrent edit is never overwritten. Reports the fields written before any failure.
 */
async function fillBlankFields(
  context: UhpAuthedContext,
  target: UhpClientContact,
  patch: { phone?: string; email?: string },
  fields: Array<UhpFillBlankField>
): Promise<{ filled: Array<UhpFillBlankField>; failed: boolean }> {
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
      return { filled, failed: true };
    }
    if (data?.length) filled.push(field);
  }
  return { filled, failed: false };
}

async function insertClients(
  context: UhpAuthedContext,
  input: { batchId: string; importSource: string; defaults: ImportDefaults },
  rows: Array<ImportRow>
): Promise<{ ok: true; created: Array<RowRef> } | { ok: false; response: NextResponse }> {
  if (!rows.length) return { ok: true, created: [] };
  const { batchId, importSource, defaults } = input;
  const { data, error } = await context.admin
    .from('uhp_clients')
    .insert(
      rows.map((row) => ({
        name: row.name,
        email: row.email ?? null,
        phone: row.phone ?? null,
        status: defaults.status,
        client_type: defaults.clientType,
        lead_owner: defaults.leadOwner ?? null,
        source_name: defaults.sourceName ?? null,
        interest_state: 'unknown',
        created_by: context.userId,
        updated_by: context.userId,
        import_batch_id: batchId,
        import_source: importSource,
        import_row_key: row.clientKey,
      }))
    )
    .select('id, import_row_key');
  if (error) {
    if (error.code === '23505') {
      return {
        ok: false,
        response: NextResponse.json(
          { error: 'This import is already being saved. Refresh and try again.' },
          { status: 409 }
        ),
      };
    }
    console.error('Failed to insert imported UHP clients:', error.message);
    return { ok: false, response: NextResponse.json({ error: FAILED }, { status: 500 }) };
  }
  const idByKey = new Map((data ?? []).map((client) => [client.import_row_key, client.id]));
  const created: Array<RowRef> = [];
  for (const row of rows) {
    const id = idByKey.get(row.clientKey);
    if (id) created.push({ clientKey: row.clientKey, id });
  }
  return { ok: true, created };
}

/** Created clients count as reached out today; updated ones do not. */
async function logInitialOutreach(
  context: UhpAuthedContext,
  created: Array<RowRef>
): Promise<boolean> {
  if (!created.length) return true;
  const { error } = await context.admin.from('uhp_client_activities').insert(
    created.map(({ id }) => ({
      client_id: id,
      activity_type: 'Interaction',
      direction: 'outbound',
      channel: null,
      title: 'Initial outreach',
      status: 'Complete',
      created_by: context.userId,
      updated_by: context.userId,
    }))
  );
  if (error) console.error('Failed to log UHP initial outreach for import:', error.message);
  return !error;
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

  // 1. Rows this batch already saved (including undone ones) are never processed again, and
  // a batch belongs to the user who started it, admins included.
  const { data: prior, error: priorError } = await admin
    .from('uhp_clients')
    .select('id, import_row_key, created_by')
    .eq('import_batch_id', batchId);
  if (priorError) {
    console.error('Failed to load UHP import batch:', priorError.message);
    return NextResponse.json({ error: FAILED }, { status: 500 });
  }
  if ((prior ?? []).some((client) => client.created_by !== userId)) {
    return NextResponse.json({ error: 'This import belongs to another user.' }, { status: 409 });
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
    const existing = await loadUhpClientContacts(admin);
    if (!existing) return NextResponse.json({ error: FAILED }, { status: 500 });
    for (const client of existing) liveById.set(client.id, client);
    classifications = classifyUhpImportRows(active, existing);
  }

  // 3–4. Decide each row.
  const { conflicts, toCreate, toUpdate } = planImport(active, classifications, liveById);

  // 5. Insert first: an insert failure stops the commit before any update is written.
  const inserted = await insertClients(auth.context, { batchId, importSource, defaults }, toCreate);
  if (!inserted.ok) return inserted.response;
  const { created } = inserted;

  // 6. Initial outreach for created clients.
  const outreachLogged = defaults.logInitialOutreach
    ? await logInitialOutreach(auth.context, created)
    : false;

  // Guarded fill-blank updates. A failed row becomes a conflict; the rest continue.
  const updated: Array<Updated> = [];
  const unchanged: Array<RowRef> = [];
  const partialFills: Array<{ id: string; filledFields: Array<UhpFillBlankField> }> = [];
  const updateResults = await Promise.all(
    toUpdate.map(async (planned) => {
      const { patch, filledFields, keptExisting } = buildUhpFillBlankPatch(
        planned.target,
        planned.row
      );
      const result = filledFields.length
        ? await fillBlankFields(auth.context, planned.target, patch, filledFields)
        : { filled: [], failed: false };
      return { planned, keptExisting, result };
    })
  );
  for (const { planned, keptExisting, result } of updateResults) {
    const ref = { clientKey: planned.row.clientKey, id: planned.target.id };
    if (result.failed) {
      conflicts.push({
        clientKey: ref.clientKey,
        reason: 'update_failed',
        matches: planned.matches,
      });
      if (result.filled.length) partialFills.push({ id: ref.id, filledFields: result.filled });
    } else if (result.filled.length) {
      updated.push({ ...ref, filledFields: result.filled, keptExisting });
    } else unchanged.push(ref);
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
  // A row whose second field failed still had its first field written; audit that too.
  for (const { id, filledFields } of [...updated, ...partialFills]) {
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
