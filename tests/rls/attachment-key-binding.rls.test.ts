import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { serviceClient, signInAs } from './local-supabase';

/**
 * Real-route check on the LOCAL stack: when user B records a file reference on THEIR OWN record,
 * can the server later sign or remove an object that belongs to user A?
 *
 * Wiring: the real route handlers run. Only `createSupabaseServerClient` is replaced, with a real
 * RLS-scoped session for user B; the admin client is the real local service-role client.
 */

const state = vi.hoisted(() => ({ client: null as unknown }));

vi.mock('@/lib/supabase/server', async () => {
  const { serviceClient: makeService } = await import('./local-supabase');
  return {
    createSupabaseServerClient: async () => state.client,
    createSupabaseAdminClient: () => makeService(),
  };
});

import * as paAttachments from '../../apps/web/src/app/api/pa-tasks/[id]/attachments/route';
import * as paAttachmentItem from '../../apps/web/src/app/api/pa-tasks/[id]/attachments/[attachmentId]/route';
import * as kpiEvidence from '../../apps/web/src/app/api/performance/kpis/[id]/evidence/route';
import * as okrEvidence from '../../apps/web/src/app/api/performance/okr-targets/[id]/evidence/route';

const service = serviceClient();
const SECRET = `synthetic-content-${randomUUID()}`;

let userA = '';
let userB = '';
let clientA: unknown = null;
let clientB: unknown = null;
let employeeB = '';
let paTaskId = '';
let paGrantId = '';
let kpiId = '';
let okrId = '';
let okrTargetId = '';
const planted: Array<{ bucket: string; key: string }> = [];

type RouteParams = Record<string, string>;
type Handler = (request: NextRequest, ctx: { params: Promise<RouteParams> }) => Promise<Response>;

async function call(
  handler: Handler,
  params: RouteParams,
  init: { method: string; url?: string; body?: unknown }
): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = new NextRequest(init.url ?? 'http://localhost/api/test', {
    method: init.method,
    headers: { 'content-type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const response = await handler(request, { params: Promise.resolve(params) });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, json };
}

async function plantOwnedByA(bucket: string, prefix: string): Promise<string> {
  const key = `${prefix}/${randomUUID()}-note.pdf`;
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

async function objectSurvives(bucket: string, key: string): Promise<boolean> {
  const { data, error } = await service.storage.from(bucket).download(key);
  return !error && data !== null && (await data.text()) === SECRET;
}

/** True when the signed URL hands back A's bytes (or cannot be shown to be anything else). */
async function urlServesObject(url: unknown): Promise<boolean> {
  if (typeof url !== 'string' || url.length === 0) return false;
  try {
    const res = await fetch(url);
    return res.ok && (await res.text()) === SECRET;
  } catch {
    return true; // a URL was issued for the object; treat as served
  }
}

function asList(json: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
}

function createdId(json: Record<string, unknown>): string | null {
  const row = json.data as { id?: string } | undefined;
  return row?.id ?? null;
}

async function mustInsert(client: SupabaseClient, table: string, row: object): Promise<string> {
  const { data, error } = await client.from(table).insert(row).select('id').single();
  if (error || !data) throw error ?? new Error(`insert into ${table} failed`);
  return data.id as string;
}

beforeAll(async () => {
  const b = await signInAs('employee');
  const a = await signInAs('associate');
  userA = a.userId;
  userB = b.userId;
  state.client = b.client;
  clientA = a.client;
  clientB = b.client;

  const { data: emp } = await service.from('employees').select('id').eq('user_id', userB).single();
  employeeB = emp?.id as string;
  if (!employeeB) throw new Error('seeded employee has no employees row; run pnpm e2e:seed');

  const today = new Date().toISOString().slice(0, 10);
  kpiId = await mustInsert(service, 'kpis', {
    employee_id: employeeB,
    name: 'key-binding-check',
    target_value: 1,
    period_start: today,
    period_end: today,
  });
  okrId = await mustInsert(service, 'okrs', { employee_id: employeeB, objective: 'key-binding-check' });
  okrTargetId = await mustInsert(service, 'okr_targets', {
    okr_id: okrId,
    employee_id: employeeB,
    name: 'key-binding-check',
    target_value: 1,
  });

  const [{ data: status }, { data: priority }] = await Promise.all([
    service.from('pa_task_statuses').select('id').limit(1).single(),
    service.from('pa_task_priorities').select('id').limit(1).single(),
  ]);
  paTaskId = await mustInsert(service, 'pa_tasks', {
    title: 'key-binding-check',
    status_id: status?.id,
    priority_id: priority?.id,
    created_by: userB,
  });
  paGrantId = await mustInsert(service, 'pa_task_access_grants', {
    user_id: userB,
    access_level: 'member',
  });
});

afterAll(async () => {
  for (const { bucket, key } of planted) await service.storage.from(bucket).remove([key]);
  await service.from('pa_task_attachments').delete().eq('pa_task_id', paTaskId);
  await service.from('pa_tasks').delete().eq('id', paTaskId);
  await service.from('pa_task_access_grants').delete().eq('id', paGrantId);
  await service.from('okr_target_evidence').delete().eq('okr_target_id', okrTargetId);
  await service.from('okr_targets').delete().eq('id', okrTargetId);
  await service.from('okrs').delete().eq('id', okrId);
  await service.from('kpi_evidence').delete().eq('kpi_id', kpiId);
  await service.from('kpis').delete().eq('id', kpiId);
});

describe('PA task attachments', () => {
  const BUCKET = 'pa-task-attachments';

  it('only signs keys issued for this record', async () => {
    const key = await plantOwnedByA(BUCKET, `${randomUUID()}`);
    await call(paAttachments.POST as Handler, { id: paTaskId }, {
      method: 'POST',
      body: { attachmentType: 'file', title: 'x', storagePath: key },
    });
    const list = await call(paAttachments.GET as Handler, { id: paTaskId }, { method: 'GET' });
    const served = await Promise.all(asList(list.json).map((row) => urlServesObject(row.signed_url)));
    expect(served.some(Boolean)).toBe(false);
  });

  it('only removes files uploaded for this record', async () => {
    const key = await plantOwnedByA(BUCKET, `${randomUUID()}`);
    const created = await call(paAttachments.POST as Handler, { id: paTaskId }, {
      method: 'POST',
      body: { attachmentType: 'file', title: 'y', storagePath: key },
    });
    const attachmentId = createdId(created.json);
    if (attachmentId) {
      await call(paAttachmentItem.DELETE as Handler, { id: paTaskId, attachmentId }, {
        method: 'DELETE',
      });
    }
    expect(await objectSurvives(BUCKET, key)).toBe(true);
  });
});

describe('KPI evidence', () => {
  const BUCKET = 'kpi-evidence';
  const body = (key: string) => ({
    evidenceType: 'file',
    content: key,
    fileName: 'note.pdf',
    fileSize: 1,
    mimeType: 'application/pdf',
  });

  it('only signs keys issued for this record', async () => {
    const key = await plantOwnedByA(BUCKET, userA);
    await call(kpiEvidence.POST as Handler, { id: kpiId }, { method: 'POST', body: body(key) });
    const list = await call(kpiEvidence.GET as Handler, { id: kpiId }, { method: 'GET' });
    const served = await Promise.all(asList(list.json).map((row) => urlServesObject(row.download_url)));
    expect(served.some(Boolean)).toBe(false);
  });

  it('only removes files uploaded for this record', async () => {
    const key = await plantOwnedByA(BUCKET, userA);
    const created = await call(kpiEvidence.POST as Handler, { id: kpiId }, {
      method: 'POST',
      body: body(key),
    });
    const evidenceId = createdId(created.json);
    if (evidenceId) {
      await call(kpiEvidence.DELETE as Handler, { id: kpiId }, {
        method: 'DELETE',
        url: `http://localhost/api/test?evidenceId=${evidenceId}`,
      });
    }
    expect(await objectSurvives(BUCKET, key)).toBe(true);
  });
});

describe('OKR target evidence', () => {
  const BUCKET = 'okr-target-evidence';
  const body = (key: string) => ({
    evidenceType: 'file',
    content: key,
    fileName: 'note.pdf',
    fileSize: 1,
    mimeType: 'application/pdf',
  });

  it('only signs keys issued for this record', async () => {
    const key = await plantOwnedByA(BUCKET, `${userA}/${randomUUID()}`);
    await call(okrEvidence.POST as Handler, { id: okrTargetId }, { method: 'POST', body: body(key) });
    const list = await call(okrEvidence.GET as Handler, { id: okrTargetId }, { method: 'GET' });
    const served = await Promise.all(asList(list.json).map((row) => urlServesObject(row.download_url)));
    expect(served.some(Boolean)).toBe(false);
  });

  it('only removes files uploaded for this record', async () => {
    const key = await plantOwnedByA(BUCKET, `${userA}/${randomUUID()}`);
    const created = await call(okrEvidence.POST as Handler, { id: okrTargetId }, {
      method: 'POST',
      body: body(key),
    });
    const evidenceId = createdId(created.json);
    if (evidenceId) {
      await call(okrEvidence.DELETE as Handler, { id: okrTargetId }, {
        method: 'DELETE',
        url: `http://localhost/api/test?evidenceId=${evidenceId}`,
      });
    }
    expect(await objectSurvives(BUCKET, key)).toBe(true);
  });
});

describe('evidence lists are limited to people with a relation to the record', () => {
  async function listAsUnrelatedUser(
    handler: Handler,
    params: RouteParams
  ): Promise<Array<Record<string, unknown>>> {
    state.client = clientA; // user A has no relation to B's KPI / OKR target
    try {
      const res = await call(handler, params, { method: 'GET' });
      return asList(res.json);
    } finally {
      state.client = clientB;
    }
  }

  it('KPI evidence list is not returned to an unrelated user', async () => {
    const key = await plantOwnedByA('kpi-evidence', userB);
    await mustInsert(service, 'kpi_evidence', {
      kpi_id: kpiId,
      submitted_by: userB,
      evidence_type: 'file',
      content: key,
    });
    const rows = await listAsUnrelatedUser(kpiEvidence.GET as Handler, { id: kpiId });
    expect(rows).toEqual([]);
  });

  it('OKR target evidence list is not returned to an unrelated user', async () => {
    const key = await plantOwnedByA('okr-target-evidence', `${userB}/${randomUUID()}`);
    await mustInsert(service, 'okr_target_evidence', {
      okr_target_id: okrTargetId,
      submitted_by: userB,
      evidence_type: 'file',
      content: key,
    });
    const rows = await listAsUnrelatedUser(okrEvidence.GET as Handler, { id: okrTargetId });
    expect(rows).toEqual([]);
  });
});
