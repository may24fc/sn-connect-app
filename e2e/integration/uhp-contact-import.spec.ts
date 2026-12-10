import { randomUUID } from 'node:crypto';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { E2E_ACCOUNTS, expect, test } from '../fixtures';

/**
 * Real-stack checks for the Outreach Tracker bulk import API (`/api/uhp/clients/import*`):
 * check, commit (create / update / skip), an idempotent replay, undo, and the denied role.
 * Requests go through middleware, the route handlers and RLS; nothing is stubbed. Fixtures
 * and every row the import creates are removed with the local service-role client.
 *
 * Commits share the 20-per-hour `bulk_imports` budget, so each run spends two of them.
 */
const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const RUN = randomUUID().slice(0, 8);
const BATCH_ID = randomUUID();
const DENIED_BATCH_ID = randomUUID();
const SHOT_BATCH_ID = randomUUID();
const EMAIL_BATCH_ID = randomUUID();
const REFUSED_BATCH_ID = randomUUID();
const NEW_NAME = `E2E Import New ${RUN}`;
const UPDATE_NAME = `E2E Import Update ${RUN}`;
const NAME_ONLY = `E2E Import NameOnly ${RUN}`;
const UPDATE_PHONE = '0455 123 987';
const UPDATE_EMAIL = `e2e-import-update-${RUN}@example.com`;

let updateTargetId = '';
let nameOnlyId = '';

test.describe('UHP contact import API', { tag: '@real-stack' }, () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    const { data, error } = await service
      .from('uhp_clients')
      .insert([
        { name: UPDATE_NAME, email: UPDATE_EMAIL, phone: null },
        { name: NAME_ONLY, email: null, phone: null },
      ])
      .select('id, name');
    if (error) throw error;
    updateTargetId = (data ?? []).find((row) => row.name === UPDATE_NAME)?.id as string;
    nameOnlyId = (data ?? []).find((row) => row.name === NAME_ONLY)?.id as string;
  });

  test.afterAll(async () => {
    await service
      .from('audit_logs')
      .delete()
      .in('record_id', [
        BATCH_ID,
        DENIED_BATCH_ID,
        SHOT_BATCH_ID,
        EMAIL_BATCH_ID,
        REFUSED_BATCH_ID,
      ]);
    // Activities cascade with the client.
    await service.from('uhp_clients').delete().eq('import_batch_id', BATCH_ID);
    await service.from('uhp_clients').delete().eq('import_batch_id', DENIED_BATCH_ID);
    // Attachments cascade with the client.
    await service.from('uhp_clients').delete().eq('import_batch_id', SHOT_BATCH_ID);
    await service
      .from('uhp_clients')
      .delete()
      .in('import_batch_id', [EMAIL_BATCH_ID, REFUSED_BATCH_ID]);
    await service.from('uhp_clients').delete().like('name', `E2E Import Soft % ${RUN}`);
    await service.from('uhp_clients').delete().in('name', [UPDATE_NAME, NAME_ONLY, NEW_NAME]);
  });

  const commitBody = {
    batchId: BATCH_ID,
    importSource: 'spreadsheet',
    defaults: {},
    rows: [
      {
        clientKey: 'row-create',
        action: 'create',
        name: NEW_NAME,
        email: `new-${RUN}@example.com`,
      },
      {
        clientKey: 'row-update',
        action: 'update',
        name: UPDATE_NAME,
        phone: UPDATE_PHONE,
        email: `different-${RUN}@example.com`,
        targetClientId: '',
      },
      { clientKey: 'row-skip', action: 'skip', name: `E2E Import Skipped ${RUN}` },
    ],
  };

  test('admin: check, commit, replay, then undo', async ({ page, loginAs }) => {
    await loginAs('admin');
    const body = {
      ...commitBody,
      rows: commitBody.rows.map((row) =>
        row.clientKey === 'row-update' ? { ...row, targetClientId: updateTargetId } : row
      ),
    };

    // Check: strong match on the email, name-only match, and a clean row.
    const checked = await page.request.post('/api/uhp/clients/import/check', {
      data: {
        rows: [
          { clientKey: 'c-strong', name: 'Someone Else', email: UPDATE_EMAIL.toUpperCase() },
          { clientKey: 'c-name', name: NAME_ONLY.toLowerCase() },
          { clientKey: 'c-new', name: NEW_NAME },
        ],
      },
    });
    expect(checked.status()).toBe(200);
    const checkData = (await checked.json()).data as Array<{
      clientKey: string;
      strength: string | null;
      matches: Array<{ id: string }>;
    }>;
    expect(checkData.map((r) => [r.clientKey, r.strength])).toEqual([
      ['c-strong', 'strong'],
      ['c-name', 'name'],
      ['c-new', null],
    ]);
    expect(checkData[0]?.matches.map((m) => m.id)).toContain(updateTargetId);
    expect(checkData[1]?.matches.map((m) => m.id)).toContain(nameOnlyId);
    expect(Object.keys(checkData[0]?.matches[0] ?? {}).sort()).toEqual([
      'email',
      'id',
      'name',
      'phone',
    ]);

    // Commit: create + update + skip.
    const committed = await page.request.post('/api/uhp/clients/import', { data: body });
    expect(committed.status()).toBe(201);
    const result = (await committed.json()).data;
    expect(result).toMatchObject({ batchId: BATCH_ID, skipped: 1, outreachLogged: true });
    expect(result.created).toHaveLength(1);
    expect(result.created[0].clientKey).toBe('row-create');
    expect(result.updated).toEqual([
      {
        clientKey: 'row-update',
        id: updateTargetId,
        filledFields: ['phone'],
        keptExisting: ['email'],
      },
    ]);
    expect(result.conflicts).toEqual([]);
    const createdId = result.created[0].id as string;

    const { data: createdRow } = await service
      .from('uhp_clients')
      .select(
        'status, client_type, lead_owner, source_name, interest_state, import_batch_id, import_source, import_row_key, created_by'
      )
      .eq('id', createdId)
      .single();
    expect(createdRow).toMatchObject({
      status: 'Prospect',
      client_type: null,
      lead_owner: null,
      source_name: '24FC',
      interest_state: 'unknown',
      import_batch_id: BATCH_ID,
      import_source: 'spreadsheet',
      import_row_key: 'row-create',
    });
    expect(createdRow?.created_by).toBeTruthy();

    const { data: outreach } = await service
      .from('uhp_client_activities')
      .select('client_id, title, direction')
      .eq('title', 'Initial outreach')
      .in('client_id', [createdId, updateTargetId])
      .is('deleted_at', null);
    expect(outreach).toEqual([
      { client_id: createdId, title: 'Initial outreach', direction: 'outbound' },
    ]);

    const { data: updatedRow } = await service
      .from('uhp_clients')
      .select('phone, email')
      .eq('id', updateTargetId)
      .single();
    expect(updatedRow).toEqual({ phone: UPDATE_PHONE, email: UPDATE_EMAIL });

    // Audit rows carry counts and field names only.
    await expect
      .poll(
        async () => {
          const { data } = await service
            .from('audit_logs')
            .select('action, metadata')
            .eq('record_id', BATCH_ID)
            .eq('action', 'import_uhp_clients');
          return data?.length ?? 0;
        },
        { timeout: 15_000 }
      )
      .toBe(1);
    const { data: audit } = await service
      .from('audit_logs')
      .select('metadata')
      .eq('record_id', BATCH_ID)
      .eq('action', 'import_uhp_clients')
      .single();
    expect(Object.keys(audit?.metadata ?? {}).sort()).toEqual(
      [
        'alreadyImported',
        'conflicts',
        'created',
        'importSource',
        'logInitialOutreach',
        'requested',
        'skipped',
        'unchanged',
        'updated',
      ].sort()
    );
    expect(JSON.stringify(audit?.metadata)).not.toContain(NEW_NAME);

    // Replay: the created row is reported as already imported and nothing is created twice.
    const replay = await page.request.post('/api/uhp/clients/import', { data: body });
    expect(replay.status()).toBe(200);
    const replayData = (await replay.json()).data;
    expect(replayData.created).toEqual([]);
    expect(replayData.alreadyImported).toEqual([{ clientKey: 'row-create', id: createdId }]);
    expect(replayData.unchanged).toEqual([{ clientKey: 'row-update', id: updateTargetId }]);
    const { count: liveCopies } = await service
      .from('uhp_clients')
      .select('id', { count: 'exact', head: true })
      .eq('name', NEW_NAME)
      .is('deleted_at', null);
    expect(liveCopies).toBe(1);

    // Undo: removes the created client and its outreach; the blank-filling update stays.
    const undone = await page.request.delete(`/api/uhp/clients/import/${BATCH_ID}`);
    expect(undone.status()).toBe(200);
    expect(await undone.json()).toEqual({ data: { deleted: 1, kept: 0 } });
    const { data: afterUndo } = await service
      .from('uhp_clients')
      .select('deleted_at')
      .eq('id', createdId)
      .single();
    expect(afterUndo?.deleted_at).toBeTruthy();
    const { data: liveOutreach } = await service
      .from('uhp_client_activities')
      .select('id')
      .eq('client_id', createdId)
      .is('deleted_at', null);
    expect(liveOutreach).toEqual([]);
    const { data: stillThere } = await service
      .from('uhp_clients')
      .select('deleted_at, phone')
      .eq('id', updateTargetId)
      .single();
    expect(stillThere).toEqual({ deleted_at: null, phone: UPDATE_PHONE });

    // A retried commit of the undone batch must not recreate the row.
    const afterUndoReplay = await page.request.post('/api/uhp/clients/import', { data: body });
    expect(afterUndoReplay.status()).toBe(200);
    expect((await afterUndoReplay.json()).data.alreadyImported).toEqual([
      { clientKey: 'row-create', id: createdId },
    ]);
  });

  test('admin: undo keeps a client that another user attached a screenshot to', async ({
    page,
    loginAs,
  }) => {
    const { data: users, error: usersError } = await service.auth.admin.listUsers({
      perPage: 1000,
    });
    if (usersError) throw usersError;
    const employee = users.users.find((user) => user.email === E2E_ACCOUNTS.employee);
    if (!employee) throw new Error('Seeded employee account not found; run `pnpm e2e:seed`');

    await loginAs('admin');
    const keptName = `E2E Import Shot ${RUN}`;
    const goneName = `E2E Import Plain ${RUN}`;
    const committed = await page.request.post('/api/uhp/clients/import', {
      data: {
        batchId: SHOT_BATCH_ID,
        importSource: 'screenshot',
        defaults: {},
        rows: [
          { clientKey: 'shot', action: 'create', name: keptName },
          { clientKey: 'plain', action: 'create', name: goneName },
        ],
      },
    });
    expect(committed.status()).toBe(201);
    const created = (await committed.json()).data.created as Array<{
      clientKey: string;
      id: string;
    }>;
    const keptId = created.find((row) => row.clientKey === 'shot')?.id as string;
    const goneId = created.find((row) => row.clientKey === 'plain')?.id as string;
    expect(keptId).toBeTruthy();
    expect(goneId).toBeTruthy();

    // A different user attached a screenshot to one client. No storage object is needed:
    // the kept client's files are never removed, and the other client has none.
    const { data: shot, error: shotError } = await service
      .from('uhp_client_attachments')
      .insert({
        client_id: keptId,
        storage_path: `e2e-import/${RUN}/foreign.png`,
        file_name: 'foreign.png',
        mime_type: 'image/png',
        file_size: 10,
        created_by: employee.id,
      })
      .select('id')
      .single();
    if (shotError) throw shotError;

    const undone = await page.request.delete(`/api/uhp/clients/import/${SHOT_BATCH_ID}`);
    expect(undone.status()).toBe(200);
    expect(await undone.json()).toEqual({ data: { deleted: 1, kept: 1 } });

    const { data: keptRow } = await service
      .from('uhp_clients')
      .select('deleted_at')
      .eq('id', keptId)
      .single();
    expect(keptRow?.deleted_at).toBeNull();
    const { data: goneRow } = await service
      .from('uhp_clients')
      .select('deleted_at')
      .eq('id', goneId)
      .single();
    expect(goneRow?.deleted_at).toBeTruthy();
    const { data: keptShot } = await service
      .from('uhp_client_attachments')
      .select('deleted_at')
      .eq('id', shot.id as string)
      .single();
    expect(keptShot?.deleted_at).toBeNull();
  });

  test('admin: a kept non-strict email is stored as typed, a not-kept one as null, and refusals store nothing', async ({
    page,
    loginAs,
  }) => {
    await loginAs('admin');
    const keptName = `E2E Import Soft Kept ${RUN}`;
    const droppedName = `E2E Import Soft Dropped ${RUN}`;
    // No top-level domain: fails the strict check, passes the relaxed one.
    const loose = `soft.kept.${RUN}@example`;
    const post = (data: unknown) => page.request.post('/api/uhp/clients/import', { data });

    const committed = await post({
      batchId: EMAIL_BATCH_ID,
      importSource: 'spreadsheet',
      defaults: {},
      rows: [
        { clientKey: 'kept', action: 'create', name: keptName, email: loose, emailApproved: true },
        // What the browser sends for a flagged email the user did not keep.
        { clientKey: 'dropped', action: 'create', name: droppedName, email: null },
      ],
    });
    expect(committed.status()).toBe(201);
    const { data: stored, error } = await service
      .from('uhp_clients')
      .select('name, email')
      .eq('import_batch_id', EMAIL_BATCH_ID);
    if (error) throw error;
    expect(Object.fromEntries((stored ?? []).map((r) => [r.name, r.email]))).toEqual({
      [keptName]: loose,
      [droppedName]: null,
    });

    // The same email without the flag is refused by the strict email check, and not stored.
    const unapproved = await post({
      batchId: REFUSED_BATCH_ID,
      importSource: 'spreadsheet',
      defaults: {},
      rows: [
        {
          clientKey: 'plain',
          action: 'create',
          name: `E2E Import Soft Plain ${RUN}`,
          email: loose,
        },
      ],
    });
    expect(unapproved.status()).toBe(400);
    expect(await unapproved.json()).toMatchObject({ error: 'Invalid import' });

    // A non-ASCII (bidi control) email is refused even when approved, so it fails the relaxed rule.
    const bidi = await post({
      batchId: REFUSED_BATCH_ID,
      importSource: 'spreadsheet',
      defaults: {},
      rows: [
        {
          clientKey: 'bidi',
          action: 'create',
          name: `E2E Import Soft Bidi ${RUN}`,
          email: 'soft\u202e@example',
          emailApproved: true,
        },
      ],
    });
    expect(bidi.status()).toBe(400);
    expect(await bidi.json()).toMatchObject({ error: 'Invalid import' });
    const { data: refused } = await service
      .from('uhp_clients')
      .select('id')
      .eq('import_batch_id', REFUSED_BATCH_ID);
    expect(refused).toEqual([]);
  });

  test('denied: an employee without a UHP grant gets 403 from check, import and undo', async ({
    page,
    loginAs,
  }) => {
    await loginAs('employee');

    const checked = await page.request.post('/api/uhp/clients/import/check', {
      data: { rows: [{ clientKey: 'k1', name: NEW_NAME }] },
    });
    expect(checked.status()).toBe(403);
    expect(await checked.json()).toEqual({ error: 'Forbidden' });

    const committed = await page.request.post('/api/uhp/clients/import', {
      data: {
        batchId: DENIED_BATCH_ID,
        importSource: 'screenshot',
        defaults: {},
        rows: [{ clientKey: 'k1', action: 'create', name: `E2E Import Denied ${RUN}` }],
      },
    });
    expect(committed.status()).toBe(403);
    expect(await committed.json()).toEqual({ error: 'Forbidden' });

    const undone = await page.request.delete(`/api/uhp/clients/import/${BATCH_ID}`);
    expect(undone.status()).toBe(403);
    expect(await undone.json()).toEqual({ error: 'Forbidden' });

    const { data: leaked } = await service
      .from('uhp_clients')
      .select('id')
      .eq('import_batch_id', DENIED_BATCH_ID);
    expect(leaked ?? []).toEqual([]);
  });
});
