import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { serviceClient, signInAs } from './local-supabase';

/**
 * Real-route and real-policy checks on the LOCAL stack for file references on PA task attachments,
 * KPI evidence and OKR target evidence.
 *
 * Wiring: real route handlers run. Only `createSupabaseServerClient` is replaced, with a real
 * RLS-scoped session; the admin client is the real local service-role client. Rows are written
 * either with the service client (to reach the route guards) or with user B's own RLS session
 * (to prove what a user can store directly, bypassing the API).
 *
 * Every refusal asserts its status code or error; every guard test first proves its row exists.
 */

const state = vi.hoisted(() => ({ client: null as unknown }));

vi.mock('@/lib/supabase/server', async () => {
  const { serviceClient: makeService } = await import('./local-supabase');
  return {
    createSupabaseServerClient: async () => state.client,
    createSupabaseAdminClient: () => makeService(),
  };
});

import * as paAttachmentItem from '../../apps/web/src/app/api/pa-tasks/[id]/attachments/[attachmentId]/route';
import * as paAttachments from '../../apps/web/src/app/api/pa-tasks/[id]/attachments/route';
import * as kpiEvidence from '../../apps/web/src/app/api/performance/kpis/[id]/evidence/route';
import * as okrEvidence from '../../apps/web/src/app/api/performance/okr-targets/[id]/evidence/route';

const service = serviceClient();
const SECRET = `synthetic-content-${randomUUID()}`;
const today = new Date().toISOString().slice(0, 10);

let userA = '';
let userB = '';
let clientA: SupabaseClient;
let clientB: SupabaseClient;
let paTaskB = '';
let paTaskOther = '';
let kpiB = '';
let kpiA = '';
let okrTargetB = '';
let okrTargetA = '';
const planted: Array<{ bucket: string; key: string }> = [];
const rows: Array<{ table: string; id: string }> = [];

type Params = Record<string, string>;
type Handler = (request: NextRequest, ctx: { params: Promise<Params> }) => Promise<Response>;
type Json = Record<string, unknown>;

async function call(
  handler: Handler,
  params: Params,
  init: { method: string; url?: string; body?: unknown; form?: FormData }
): Promise<{ status: number; json: Json }> {
  const request = new NextRequest(init.url ?? 'http://localhost/api/test', {
    method: init.method,
    ...(init.form
      ? { body: init.form }
      : {
          headers: { 'content-type': 'application/json' },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        }),
  });
  const response = await handler(request, { params: Promise.resolve(params) });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Json };
}

async function as<T>(client: SupabaseClient, run: () => Promise<T>): Promise<T> {
  const previous = state.client;
  state.client = client;
  try {
    return await run();
  } finally {
    state.client = previous;
  }
}

async function plant(bucket: string, key: string): Promise<string> {
  const { error } = await service.storage
    .from(bucket)
    .upload(key, new Blob([SECRET], { type: 'application/pdf' }), {
      contentType: 'application/pdf',
      upsert: true,
    });
  if (error) throw error;
  planted.push({ bucket, key });
  return key;
}

async function exists(bucket: string, key: string): Promise<boolean> {
  const { data, error } = await service.storage.from(bucket).download(key);
  return !error && data !== null && (await data.text()) === SECRET;
}

async function urlServesObject(url: unknown): Promise<boolean> {
  if (typeof url !== 'string' || url.length === 0) return false;
  try {
    const res = await fetch(url);
    return res.ok && (await res.text()) === SECRET;
  } catch {
    return false;
  }
}

async function mustInsert(table: string, row: object): Promise<string> {
  const { data, error } = await service.from(table).insert(row).select('id').single();
  if (error || !data) throw new Error(`insert into ${table} failed: ${error?.message}`);
  rows.push({ table, id: data.id as string });
  return data.id as string;
}

async function employeeIdFor(userId: string): Promise<string> {
  const { data } = await service.from('employees').select('id').eq('user_id', userId).single();
  if (!data) throw new Error('seeded user has no employees row; run pnpm e2e:seed');
  return data.id as string;
}

interface Area {
  bucket: string;
  table: string;
  keyColumn: 'storage_path' | 'content';
  recordColumn: 'pa_task_id' | 'kpi_id' | 'okr_target_id';
  urlField: 'signed_url' | 'download_url';
  ownRecord: string;
  otherRecord: string;
  list: Handler;
  listParams: Params;
  /** Keys that point outside this record's own file folder. */
  foreignKeys: () => Array<string>;
  /** A correctly scoped key for B's record. */
  ownKey: () => string;
  rowFor: (owner: string, record: string, key: string) => Record<string, unknown>;
  remove: (rowId: string) => Promise<{ status: number }>;
  postFile: (file: File) => Promise<{ status: number; json: Json }>;
  postJsonFile: (key: string) => Promise<{ status: number }>;
}

function evidenceRow(
  column: 'kpi_id' | 'okr_target_id'
): (owner: string, record: string, key: string) => Record<string, unknown> {
  return (owner, record, key) => ({
    [column]: record,
    submitted_by: owner,
    evidence_type: 'file',
    content: key,
    file_name: 'proof.pdf',
    mime_type: 'application/pdf',
  });
}

function postForm(handler: Handler, params: Params, file: File) {
  const form = new FormData();
  form.append('file', file);
  return call(handler, params, { method: 'POST', form });
}

const AREAS: Record<string, () => Area> = {
  'PA task attachments': () => ({
    bucket: 'pa-task-attachments',
    table: 'pa_task_attachments',
    keyColumn: 'storage_path',
    recordColumn: 'pa_task_id',
    urlField: 'signed_url',
    ownRecord: paTaskB,
    otherRecord: paTaskOther,
    list: paAttachments.GET as Handler,
    listParams: { id: paTaskB },
    foreignKeys: () => [`${paTaskOther}/${randomUUID()}-proof.pdf`],
    ownKey: () => `${paTaskB}/${randomUUID()}-proof.pdf`,
    rowFor: (owner, record, key) => ({
      pa_task_id: record,
      attachment_type: 'file',
      title: 'proof',
      storage_path: key,
      created_by: owner,
    }),
    remove: (rowId) =>
      call(
        paAttachmentItem.DELETE as Handler,
        { id: paTaskB, attachmentId: rowId },
        { method: 'DELETE' }
      ),
    postFile: (file) => postForm(paAttachments.POST as Handler, { id: paTaskB }, file),
    postJsonFile: (key) =>
      call(
        paAttachments.POST as Handler,
        { id: paTaskB },
        {
          method: 'POST',
          body: { attachmentType: 'file', title: 'x', storagePath: key },
        }
      ),
  }),
  'KPI evidence': () => ({
    bucket: 'kpi-evidence',
    table: 'kpi_evidence',
    keyColumn: 'content',
    recordColumn: 'kpi_id',
    urlField: 'download_url',
    ownRecord: kpiB,
    otherRecord: kpiA,
    list: kpiEvidence.GET as Handler,
    listParams: { id: kpiB },
    foreignKeys: () => [
      `${userA}/${kpiA}/${randomUUID()}-proof.pdf`, // another user's folder
      `${userB}/${kpiA}/${randomUUID()}-proof.pdf`, // own folder, another record
      `${userA}/${kpiB}/${randomUUID()}-proof.pdf`, // another user's folder, this record
    ],
    ownKey: () => `${userB}/${kpiB}/${randomUUID()}-proof.pdf`,
    rowFor: evidenceRow('kpi_id'),
    remove: (rowId) =>
      call(
        kpiEvidence.DELETE as Handler,
        { id: kpiB },
        {
          method: 'DELETE',
          url: `http://localhost/api/test?evidenceId=${rowId}`,
        }
      ),
    postFile: () =>
      Promise.reject(new Error('No route creates KPI file evidence; tests seed it server-side')),
    postJsonFile: (key) =>
      call(
        kpiEvidence.POST as Handler,
        { id: kpiB },
        {
          method: 'POST',
          body: { evidenceType: 'file', content: key, fileName: 'proof.pdf' },
        }
      ),
  }),
  'OKR target evidence': () => ({
    bucket: 'okr-target-evidence',
    table: 'okr_target_evidence',
    keyColumn: 'content',
    recordColumn: 'okr_target_id',
    urlField: 'download_url',
    ownRecord: okrTargetB,
    otherRecord: okrTargetA,
    list: okrEvidence.GET as Handler,
    listParams: { id: okrTargetB },
    foreignKeys: () => [
      `${userA}/${okrTargetA}/${randomUUID()}-proof.pdf`,
      `${userB}/${okrTargetA}/${randomUUID()}-proof.pdf`,
      `${userA}/${okrTargetB}/${randomUUID()}-proof.pdf`,
    ],
    ownKey: () => `${userB}/${okrTargetB}/${randomUUID()}-proof.pdf`,
    rowFor: evidenceRow('okr_target_id'),
    remove: (rowId) =>
      call(
        okrEvidence.DELETE as Handler,
        { id: okrTargetB },
        {
          method: 'DELETE',
          url: `http://localhost/api/test?evidenceId=${rowId}`,
        }
      ),
    postFile: (file) => postForm(okrEvidence.POST as Handler, { id: okrTargetB }, file),
    postJsonFile: (key) =>
      call(
        okrEvidence.POST as Handler,
        { id: okrTargetB },
        {
          method: 'POST',
          body: { evidenceType: 'file', content: key, fileName: 'proof.pdf' },
        }
      ),
  }),
};

function areaFor(name: string): Area {
  const make = AREAS[name];
  if (!make) throw new Error(`unknown area ${name}`);
  return make();
}

async function listRows(area: Area): Promise<{ status: number; rows: Array<Json> }> {
  const res = await call(area.list, area.listParams, { method: 'GET' });
  return {
    status: res.status,
    rows: Array.isArray(res.json.data) ? (res.json.data as Array<Json>) : [],
  };
}

/** Inserts a row with the service client; null when the database itself refuses it. */
async function serviceInsert(area: Area, key: string): Promise<string | null> {
  const { data, error } = await service
    .from(area.table)
    .insert(area.rowFor(userB, area.ownRecord, key))
    .select('id')
    .single();
  if (error || !data) return null;
  rows.push({ table: area.table, id: data.id as string });
  return data.id as string;
}

/** Inserts a row through user B's own RLS session. */
async function sessionInsert(
  area: Area,
  record: string,
  key: string
): Promise<{ id: string | null; error: string | null }> {
  const { data, error } = await clientB
    .from(area.table)
    .insert(area.rowFor(userB, record, key))
    .select('id')
    .single();
  if (error || !data) return { id: null, error: error?.message ?? 'no row' };
  rows.push({ table: area.table, id: data.id as string });
  return { id: data.id as string, error: null };
}

async function readColumn(area: Area, id: string, column: string): Promise<unknown> {
  const { data } = await service.from(area.table).select(column).eq('id', id).single();
  return (data as Record<string, unknown> | null)?.[column] ?? null;
}

/** Signs/removes through the real routes for a row that already exists; returns what went wrong. */
async function exerciseRow(area: Area, id: string, key: string): Promise<Array<string>> {
  const failures: Array<string> = [];
  const listed = await listRows(area);
  const row = listed.rows.find((r) => r.id === id);
  if (listed.status !== 200 || !row) return ['row not listed'];
  if (row[area.urlField] != null) failures.push('issued a link for another record’s file');
  if (await urlServesObject(row[area.urlField])) failures.push('signed another record’s file');
  const removed = await area.remove(id);
  if (removed.status !== 200) failures.push(`delete answered ${removed.status}`);
  if (!(await exists(area.bucket, key))) failures.push('removed another record’s file');
  return failures;
}

beforeAll(async () => {
  const [a, b] = await Promise.all([signInAs('associate'), signInAs('employee')]);
  userA = a.userId;
  userB = b.userId;
  clientA = a.client;
  clientB = b.client;
  state.client = clientB;

  const [employeeA, employeeB] = await Promise.all([employeeIdFor(userA), employeeIdFor(userB)]);

  const makeKpi = (employeeId: string) =>
    mustInsert('kpis', {
      employee_id: employeeId,
      name: 'key-binding-check',
      target_value: 1,
      period_start: today,
      period_end: today,
    });
  kpiB = await makeKpi(employeeB);
  kpiA = await makeKpi(employeeA);

  const makeTarget = async (employeeId: string) => {
    const okrId = await mustInsert('okrs', {
      employee_id: employeeId,
      objective: 'key-binding-check',
    });
    return mustInsert('okr_targets', {
      okr_id: okrId,
      employee_id: employeeId,
      name: 'key-binding-check',
      target_value: 1,
    });
  };
  okrTargetB = await makeTarget(employeeB);
  okrTargetA = await makeTarget(employeeA);

  const [{ data: status }, { data: priority }] = await Promise.all([
    service.from('pa_task_statuses').select('id').limit(1).single(),
    service.from('pa_task_priorities').select('id').limit(1).single(),
  ]);
  const makeTask = () =>
    mustInsert('pa_tasks', {
      title: 'key-binding-check',
      status_id: status?.id,
      priority_id: priority?.id,
      created_by: userB,
    });
  paTaskB = await makeTask();
  paTaskOther = await makeTask();
  await mustInsert('pa_task_access_grants', { user_id: userB, access_level: 'member' });
});

afterAll(async () => {
  for (const { bucket, key } of planted) await service.storage.from(bucket).remove([key]);
  await service.from('pa_task_attachments').delete().in('pa_task_id', [paTaskB, paTaskOther]);
  await service.from('kpi_evidence').delete().in('kpi_id', [kpiA, kpiB]);
  await service.from('okr_target_evidence').delete().in('okr_target_id', [okrTargetA, okrTargetB]);
  // Parents last, in dependency order (rows were recorded parents-first).
  for (const row of [...rows].reverse()) await service.from(row.table).delete().eq('id', row.id);
});

describe.each(Object.keys(AREAS))('%s', (name) => {
  it('rejects a file reference sent as JSON with 400', async () => {
    const a = areaFor(name);
    const key = await plant(a.bucket, a.foreignKeys()[0] as string);
    const res = await a.postJsonFile(key);
    expect(res.status).toBe(400);
  });

  it('returns no link and removes nothing for a row stored with another record’s key', async () => {
    const a = areaFor(name);
    const failures: Array<string> = [];
    for (const key of a.foreignKeys()) {
      await plant(a.bucket, key);
      const id = await serviceInsert(a, key);
      expect(id).not.toBeNull();
      failures.push(...(await exerciseRow(a, id as string, key)));
    }
    expect(failures).toEqual([]);
  });

  it('refuses a direct insert of another record’s key with the user’s own session', async () => {
    const a = areaFor(name);
    const accepted: Array<string> = [];
    for (const key of a.foreignKeys()) {
      const { id } = await sessionInsert(a, a.ownRecord, key);
      if (id)
        accepted.push(
          key.replaceAll(userA, '<A>').replaceAll(userB, '<B>').replaceAll(a.otherRecord, '<other>')
        );
    }
    expect(accepted).toEqual([]);
  });

  it('never signs or removes a file for a row re-pointed with the user’s own session', async () => {
    const a = areaFor(name);
    const foreign = await plant(a.bucket, a.foreignKeys()[0] as string);
    const id = await serviceInsert(a, a.ownKey()); // own key, no object stored for it
    expect(id).not.toBeNull();
    await clientB
      .from(a.table)
      .update({ [a.keyColumn]: foreign })
      .eq('id', id as string);
    expect(await exerciseRow(a, id as string, foreign)).toEqual([]);
  });

  it('refuses re-pointing an own row at another file', async () => {
    const a = areaFor(name);
    const own = await plant(a.bucket, a.ownKey());
    const id = await serviceInsert(a, own);
    expect(id).not.toBeNull();
    await clientB
      .from(a.table)
      .update({ [a.keyColumn]: a.foreignKeys()[0] })
      .eq('id', id as string);
    expect(await readColumn(a, id as string, a.keyColumn)).toBe(own);
  });

  it('refuses moving an own row to another record', async () => {
    const a = areaFor(name);
    const own = await plant(a.bucket, a.ownKey());
    const id = await serviceInsert(a, own);
    expect(id).not.toBeNull();
    await clientB
      .from(a.table)
      .update({ [a.recordColumn]: a.otherRecord })
      .eq('id', id as string);
    expect(await readColumn(a, id as string, a.recordColumn)).toBe(a.ownRecord);
  });

  it('does not let the user delete another record’s file directly from storage', async () => {
    const a = areaFor(name);
    const key = await plant(a.bucket, a.foreignKeys()[0] as string);
    const { error } = await sessionInsert(a, a.ownRecord, key); // a row naming the file
    expect(error).not.toBeNull();
    await clientB.storage.from(a.bucket).remove([key]);
    expect(await exists(a.bucket, key)).toBe(true);
  });

  it('answers 403 to a user with no relation to the record', async () => {
    const a = areaFor(name);
    const res = await as(clientA, () => call(a.list, a.listParams, { method: 'GET' }));
    expect(res.status).toBe(403);
  });

  it('signs a correctly scoped file and removes it with the row', async () => {
    const a = areaFor(name);
    let id: string | null;
    let key: string;
    if (name === 'KPI evidence') {
      key = await plant(a.bucket, a.ownKey());
      id = await serviceInsert(a, key);
    } else {
      const created = await a.postFile(
        new File([SECRET], 'proof.pdf', { type: 'application/pdf' })
      );
      expect(created.status).toBe(201);
      const row = created.json.data as Json;
      id = row.id as string;
      key = row[a.keyColumn] as string;
      planted.push({ bucket: a.bucket, key });
      rows.push({ table: a.table, id });
    }
    expect(id).not.toBeNull();
    const listed = await listRows(a);
    expect(listed.status).toBe(200);
    expect(await urlServesObject(listed.rows.find((r) => r.id === id)?.[a.urlField])).toBe(true);
    expect((await a.remove(id as string)).status).toBe(200);
    expect(await exists(a.bucket, key)).toBe(false);
  });
});

describe('PA task attachments: a key already stored on a row', () => {
  const BUCKET = 'pa-task-attachments';
  let storedKey = '';

  beforeAll(async () => {
    storedKey = await plant(BUCKET, `${paTaskB}/${randomUUID()}-stored.pdf`);
    await mustInsert('pa_task_attachments', {
      pa_task_id: paTaskB,
      attachment_type: 'file',
      title: 'stored',
      storage_path: storedKey,
      created_by: userA,
    });
  });

  it('refuses a second row that names the same file', async () => {
    const { id, error } = await sessionInsert(areaFor('PA task attachments'), paTaskB, storedKey);
    expect(error).not.toBeNull();
    expect(id).toBeNull();
  });

  it('keeps the file when the user deletes their own duplicate row through the API', async () => {
    // A row written before the writes moved server-side: same key as A's row, owned by B.
    const area = areaFor('PA task attachments');
    const id = await serviceInsert(area, storedKey);
    expect(id).not.toBeNull();
    expect((await area.remove(id as string)).status).toBe(200);
    expect(await exists(BUCKET, storedKey)).toBe(true);
  });

  it('keeps the file when the user deletes it directly from storage', async () => {
    const { error } = await sessionInsert(areaFor('PA task attachments'), paTaskB, storedKey);
    expect(error).not.toBeNull();
    await clientB.storage.from(BUCKET).remove([storedKey]);
    expect(await exists(BUCKET, storedKey)).toBe(true);
  });
});

describe('OKR target evidence: a key already stored on another row', () => {
  const BUCKET = 'okr-target-evidence';

  it('keeps the file when the user deletes their own duplicate row through the API', async () => {
    const area = areaFor('OKR target evidence');
    // The stored key sits in the user's own folder for this target, so the prefix check passes;
    // only the shared-key guard can protect the other row's file.
    const key = await plant(BUCKET, area.ownKey());
    await mustInsert(area.table, area.rowFor(userA, area.ownRecord, key)); // the other row
    const duplicate = await serviceInsert(area, key);
    expect(duplicate).not.toBeNull();
    expect((await area.remove(duplicate as string)).status).toBe(200);
    expect(await exists(BUCKET, key)).toBe(true);
  });
});
