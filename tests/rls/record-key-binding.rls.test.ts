import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';

/**
 * Policy and route checks on the LOCAL stack for file references that live in ordinary rows
 * (internship daily logs, project documentation, documents and expense entries, job
 * applications, ticket attachments).
 *
 * Two kinds of case, whatever mechanism the database uses to refuse a write:
 * - policy cases: user B writes straight to a table with their own RLS session and the write
 *   must be refused (an error, or zero rows changed; each case asserts which);
 * - route cases: a row that already exists (written with the service client, as older rows were)
 *   must not get another record's file signed or removed by the real route.
 * Positive controls go through the app's own routes, so they hold whether or not clients may
 * write the tables directly.
 *
 * Wiring: real route handlers run. Only `createSupabaseServerClient` is replaced with a real RLS
 * session; the admin client is the real local service-role client.
 */

const state = vi.hoisted(() => ({ client: null as unknown }));

vi.mock('@/lib/supabase/server', async () => {
  const { serviceClient: makeService } = await import('./local-supabase');
  return {
    createSupabaseServerClient: async () => state.client,
    createSupabaseAdminClient: () => makeService(),
  };
});

import * as documentUpload from '../../apps/web/src/app/api/documents/upload/route';
import * as expenseLog from '../../apps/web/src/app/api/expenses/log/route';
import * as expenses from '../../apps/web/src/app/api/expenses/route';
import * as dailyLogAttachments from '../../apps/web/src/app/api/internships/[id]/logs/[logId]/attachments/route';
import * as dailyLogs from '../../apps/web/src/app/api/internships/[id]/logs/route';
import * as invoiceDocument from '../../apps/web/src/app/api/invoices/[id]/document/route';
import * as projectDocumentation from '../../apps/web/src/app/api/projects/[id]/documentation/route';

const service = serviceClient();
const SECRET = `synthetic-content-${randomUUID()}`;

function dayOffset(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}
const today = dayOffset(0);

let userA = '';
let userB = '';
let employeeA = '';
let employeeB = '';
let departmentB: string | null = null;
let clientB: SupabaseClient;
const planted: Array<{ bucket: string; key: string }> = [];
const cleanups: Array<() => Promise<unknown>> = [];

type Handler = (
  request: NextRequest,
  ctx: { params: Promise<Record<string, string>> }
) => Promise<Response>;
type Json = Record<string, unknown>;

async function call(
  handler: Handler,
  params: Record<string, string>,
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

async function plant(
  bucket: string,
  key: string,
  contentType = 'application/pdf'
): Promise<string> {
  const { error } = await service.storage
    .from(bucket)
    .upload(key, new Blob([SECRET], { type: contentType }), { contentType, upsert: true });
  if (error) throw error;
  planted.push({ bucket, key });
  return key;
}

async function survives(bucket: string, key: string): Promise<boolean> {
  const { data, error } = await service.storage.from(bucket).download(key);
  return !error && data !== null && (await data.text()) === SECRET;
}

/** Strict: true only when the link was fetched and returned the planted bytes. */
async function urlServesObject(url: unknown): Promise<boolean> {
  if (typeof url !== 'string' || url.length === 0) return false;
  try {
    const res = await fetch(url);
    return res.ok && (await res.text()) === SECRET;
  } catch {
    return false;
  }
}

/** Inserts with the service client and registers the row for cleanup. */
async function mustInsert(table: string, row: object): Promise<string> {
  const { data, error } = await service.from(table).insert(row).select('id').single();
  if (error || !data) throw new Error(`insert into ${table} failed: ${error?.message}`);
  const id = data.id as string;
  cleanups.push(async () => service.from(table).delete().eq('id', id));
  return id;
}

function trackRow(table: string, id: string): void {
  cleanups.push(async () => service.from(table).delete().eq('id', id));
}

async function employeeIdFor(userId: string): Promise<string> {
  const { data } = await service.from('employees').select('id').eq('user_id', userId).single();
  if (!data) throw new Error('seeded user has no employees row; run pnpm e2e:seed');
  return data.id as string;
}

/** A write counts as refused when it errors or changes no row; the caller asserts which. */
function outcomeOf(result: { data: unknown; error: { message: string } | null }):
  | 'error'
  | 'no-rows'
  | 'changed' {
  if (result.error) return 'error';
  return Array.isArray(result.data) && result.data.length === 0 ? 'no-rows' : 'changed';
}

type Refusal = { code: string; message: RegExp };

/** The guard that is expected to refuse a write, named by its own error code and text. */
const TRIGGER = {
  internshipFolder: { code: '42501', message: /not in this internship's folder/ },
  projectFolder: { code: '42501', message: /not in this project's folder/ },
  documentFolder: { code: '42501', message: /not in this employee's folder/ },
  receiptOwner: { code: '42501', message: /does not belong to this expense's employee/ },
  attachmentShape: { code: '22023', message: /missing its file path/ },
} satisfies Record<string, Refusal>;
/** A row-level security policy refused first (no policy lets this role write the row). */
const RLS_POLICY: Refusal = { code: '42501', message: /row-level security/ };
/** The table privilege was revoked, so the statement is refused before any policy or trigger. */
const REVOKED_PRIVILEGE: Refusal = { code: '42501', message: /permission denied/ };
const UNIQUE_KEY: Refusal = { code: '23505', message: /duplicate key value/ };

function expectRefusal(
  result: { error: { code?: string; message: string } | null },
  refusal: Refusal
): void {
  expect(result.error).not.toBeNull();
  expect(result.error?.code).toBe(refusal.code);
  expect(result.error?.message).toMatch(refusal.message);
}

function logBody(logDate: string) {
  return {
    logDate,
    hoursWorked: 1,
    projectEntries: [
      { projectFocus: 'focus', challenge: 'challenge', actionTaken: 'action', outcome: 'outcome' },
    ],
    status: 'draft',
  };
}

beforeAll(async () => {
  const [b, a] = await Promise.all([signInAs('employee'), signInAs('associate')]);
  userA = a.userId;
  userB = b.userId;
  clientB = b.client;
  state.client = clientB;
  employeeA = await employeeIdFor(userA);
  employeeB = await employeeIdFor(userB);
  const { data: profileB } = await service
    .from('users')
    .select('department_id')
    .eq('id', userB)
    .single();
  departmentB = (profileB?.department_id as string | null) ?? null; // some users see a department-scoped list
});

afterAll(async () => {
  for (const { bucket, key } of planted) await service.storage.from(bucket).remove([key]);
  for (const cleanup of [...cleanups].reverse()) await cleanup().catch(() => undefined);
});

describe('internship daily log attachments', () => {
  const BUCKET = 'associate-daily-log-attachments';
  let internshipA = '';
  let internshipB = '';
  let draftLogB = '';
  let otherKey = '';

  const element = (filePath: string) => ({
    id: randomUUID(),
    fileName: 'proof.pdf',
    filePath,
    fileSize: 1,
    mimeType: 'application/pdf',
  });

  beforeAll(async () => {
    const make = (employeeId: string) =>
      mustInsert('internships', {
        employee_id: employeeId,
        start_date: today,
        end_date: today,
        department: 'key-binding-check',
      });
    internshipA = await make(employeeA);
    internshipB = await make(employeeB);
    draftLogB = await mustInsert('intern_daily_logs', {
      internship_id: internshipB,
      log_date: today,
      hours_worked: 1,
      tasks_completed: 'key-binding-check',
      status: 'draft',
    });
    otherKey = await plant(BUCKET, `${internshipA}/${randomUUID()}/proof.pdf`);
  });

  it('refuses a direct insert with an attachment outside the intern’s own folder', async () => {
    const result = await clientB
      .from('intern_daily_logs')
      .insert({
        internship_id: internshipB,
        log_date: dayOffset(1),
        hours_worked: 1,
        tasks_completed: 'key-binding-check',
        status: 'draft',
        attachments: [element(otherKey)],
      })
      .select('id');
    for (const row of result.data ?? []) trackRow('intern_daily_logs', (row as { id: string }).id);
    expectRefusal(result, TRIGGER.internshipFolder);
  });

  it('refuses a direct update of an own draft that points outside the intern’s own folder', async () => {
    const result = await clientB
      .from('intern_daily_logs')
      .update({ attachments: [element(otherKey)] })
      .eq('id', draftLogB)
      .select('id');
    // The draft self-update policy is dropped, so no row is visible to update (RLS, zero rows).
    expect(result.error).toBeNull();
    expect(outcomeOf(result)).toBe('no-rows');
    const { data: stored } = await service
      .from('intern_daily_logs')
      .select('attachments')
      .eq('id', draftLogB)
      .single();
    expect(JSON.stringify(stored?.attachments ?? [])).not.toContain(otherKey);
  });

  it('keeps another internship’s file when an older row names it (sign and remove)', async () => {
    const olderLog = await mustInsert('intern_daily_logs', {
      internship_id: internshipB,
      log_date: dayOffset(2),
      hours_worked: 1,
      tasks_completed: 'key-binding-check',
      status: 'draft',
      attachments: [element(otherKey)],
    });
    const listed = await call(
      dailyLogAttachments.GET as Handler,
      { id: internshipB, logId: olderLog },
      { method: 'GET' }
    );
    expect(listed.status).toBe(200);
    const rows = Array.isArray(listed.json.data) ? (listed.json.data as Array<Json>) : [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.signedUrl ?? null).toBeNull();

    const patched = await call(
      dailyLogs.PATCH as Handler,
      { id: internshipB },
      { method: 'PATCH', body: { logId: olderLog, retainedAttachments: [] } }
    );
    expect(patched.status).toBe(200);
    expect(await survives(BUCKET, otherKey)).toBe(true);
  });

  it('control: a draft with an own file is created, signed, and its file removed on discard', async () => {
    const form = new FormData();
    form.append('payload', JSON.stringify(logBody(dayOffset(3))));
    form.append('files', new File([SECRET], 'proof.pdf', { type: 'application/pdf' }));
    const created = await call(
      dailyLogs.POST as Handler,
      { id: internshipB },
      { method: 'POST', form }
    );
    expect(created.status).toBe(201);
    const row = created.json.data as { id: string; attachments: Array<{ filePath: string }> };
    trackRow('intern_daily_logs', row.id);
    const ownKey = row.attachments[0]?.filePath as string;
    expect(ownKey.startsWith(`${internshipB}/`)).toBe(true);
    planted.push({ bucket: BUCKET, key: ownKey });

    const listed = await call(
      dailyLogAttachments.GET as Handler,
      { id: internshipB, logId: row.id },
      { method: 'GET' }
    );
    expect(listed.status).toBe(200);
    const served = (listed.json.data as Array<Json>)[0]?.signedUrl;
    expect(await urlServesObject(served)).toBe(true);

    const discarded = await call(
      dailyLogs.PATCH as Handler,
      { id: internshipB },
      { method: 'PATCH', body: { logId: row.id, retainedAttachments: [] } }
    );
    expect(discarded.status).toBe(200);
    expect(await survives(BUCKET, ownKey)).toBe(false);
  });
});

describe('project documentation', () => {
  const BUCKET = 'project-documentations';
  let projectA = '';
  let projectB = '';
  let otherKey = '';

  beforeAll(async () => {
    const make = (lead: string) =>
      mustInsert('projects', {
        name: 'key-binding-check',
        lead_user_id: lead,
        created_by: lead,
        start_date: today,
        target_end_date: today,
      });
    projectA = await make(userA);
    projectB = await make(userB);
    otherKey = await plant(BUCKET, `${projectA}/${userA}/${randomUUID()}-doc.pdf`);
    cleanups.push(async () =>
      service.from('project_documentations').delete().eq('project_id', projectB)
    );
  });

  const fileRow = (content: string) => ({
    project_id: projectB,
    submitted_by: userB,
    documentation_type: 'file',
    content,
    file_name: 'doc.pdf',
  });

  it('refuses a direct file row whose content is outside the project’s own folder', async () => {
    const result = await clientB
      .from('project_documentations')
      .insert(fileRow(otherKey))
      .select('id');
    for (const row of result.data ?? [])
      trackRow('project_documentations', (row as { id: string }).id);
    expectRefusal(result, REVOKED_PRIVILEGE);
  });

  it('refuses a direct update of an own file row to a path outside the project’s folder', async () => {
    const ownKey = `${projectB}/${userB}/${randomUUID()}-doc.pdf`;
    const rowId = await mustInsert('project_documentations', fileRow(ownKey));
    const result = await clientB
      .from('project_documentations')
      .update({ content: otherKey })
      .eq('id', rowId)
      .select('id');
    expectRefusal(result, REVOKED_PRIVILEGE);
    const { data: stored } = await service
      .from('project_documentations')
      .select('content')
      .eq('id', rowId)
      .single();
    expect(stored?.content).toBe(ownKey);
  });

  it('keeps another project’s file when an older row names it (sign and remove)', async () => {
    const rowId = await mustInsert('project_documentations', fileRow(otherKey));
    const listed = await call(
      projectDocumentation.GET as Handler,
      { id: projectB },
      { method: 'GET' }
    );
    expect(listed.status).toBe(200);
    const row = (listed.json.data as Array<Json>).find((item) => item.id === rowId);
    expect(row).toBeDefined();
    expect(row?.access_url ?? null).toBeNull();

    const removed = await call(
      projectDocumentation.DELETE as Handler,
      { id: projectB },
      { method: 'DELETE', url: `http://localhost/api/test?documentationId=${rowId}` }
    );
    expect(removed.status).toBe(200);
    expect(await survives(BUCKET, otherKey)).toBe(true);
  });

  it('control: an uploaded file is signed and removed with its row', async () => {
    const form = new FormData();
    form.append('file', new File([SECRET], 'doc.pdf', { type: 'application/pdf' }));
    const created = await call(
      projectDocumentation.POST as Handler,
      { id: projectB },
      { method: 'POST', form }
    );
    expect(created.status).toBe(201);
    const row = created.json.data as { id: string; content: string };
    trackRow('project_documentations', row.id);
    planted.push({ bucket: BUCKET, key: row.content });
    expect(row.content.startsWith(`${projectB}/`)).toBe(true);

    const listed = await call(
      projectDocumentation.GET as Handler,
      { id: projectB },
      { method: 'GET' }
    );
    const listedRow = (listed.json.data as Array<Json>).find((item) => item.id === row.id);
    expect(await urlServesObject(listedRow?.access_url)).toBe(true);

    const removed = await call(
      projectDocumentation.DELETE as Handler,
      { id: projectB },
      { method: 'DELETE', url: `http://localhost/api/test?documentationId=${row.id}` }
    );
    expect(removed.status).toBe(200);
    expect(await survives(BUCKET, row.content)).toBe(false);
  });
});

describe('documents and expense receipts', () => {
  const BUCKET = 'expense-receipts';
  let createdBucket = false;

  const documentRow = (employeeId: string, uploadedBy: string, filePath: string) => ({
    employee_id: employeeId,
    document_type: 'other',
    file_name: 'receipt.pdf',
    file_path: filePath,
    mime_type: 'application/pdf',
    uploaded_by: uploadedBy,
    created_by: uploadedBy,
  });

  const entryRow = (receiptDocumentId: string) => ({
    employee_id: employeeB,
    submitted_by: userB,
    source_type: 'staff_request',
    receipt_document_id: receiptDocumentId,
    vendor_name: 'key-binding-check',
    transaction_date: today,
    total_amount: 1,
    ...(departmentB ? { department_id: departmentB } : {}),
  });

  // The bucket is not created by any migration: make it on the local stack only when missing,
  // and remove it afterwards only if this file created it.
  beforeAll(async () => {
    const { data: buckets } = await service.storage.listBuckets();
    if (buckets?.some((bucket) => bucket.name === BUCKET)) return;
    const { error } = await service.storage.createBucket(BUCKET, { public: false });
    if (error) throw error;
    createdBucket = true;
  });

  afterAll(async () => {
    if (!createdBucket) return;
    await service.storage.emptyBucket(BUCKET);
    await service.storage.deleteBucket(BUCKET);
  });

  async function previewFor(entryId: string): Promise<{ found: boolean; url: unknown }> {
    const res = await call(
      expenses.GET as Handler,
      {},
      { method: 'GET', url: 'http://localhost/api/expenses' }
    );
    expect(res.status).toBe(200);
    const row = (res.json.data as Array<Json>).find((item) => item.id === entryId);
    return { found: row !== undefined, url: row?.receipt_preview_url ?? null };
  }

  it('refuses a direct document row whose file path is in another employee’s folder', async () => {
    const result = await clientB
      .from('documents')
      .insert(documentRow(employeeB, userB, `${employeeA}/other/${randomUUID()}-receipt.pdf`))
      .select('id');
    for (const row of result.data ?? []) trackRow('documents', (row as { id: string }).id);
    expectRefusal(result, TRIGGER.documentFolder);
  });

  it('refuses a direct expense entry that references another employee’s document', async () => {
    const otherDocument = await mustInsert(
      'documents',
      documentRow(employeeA, userA, `${employeeA}/other/${randomUUID()}-receipt.pdf`)
    );
    const result = await clientB
      .from('expense_entries')
      .insert(entryRow(otherDocument))
      .select('id');
    for (const row of result.data ?? []) trackRow('expense_entries', (row as { id: string }).id);
    expectRefusal(result, TRIGGER.receiptOwner);
  });

  it('accepts a direct document row with a valid key in the employee’s own folder', async () => {
    const result = await clientB
      .from('documents')
      .insert(documentRow(employeeB, userB, `${employeeB}/other/${randomUUID()}-a.pdf`))
      .select('id');
    for (const row of result.data ?? []) trackRow('documents', (row as { id: string }).id);
    expect(result.error).toBeNull();
    expect(outcomeOf(result)).toBe('changed');
  });

  it('accepts a direct expense entry that references the employee’s own valid document', async () => {
    const ownDocument = await mustInsert(
      'documents',
      documentRow(employeeB, userB, `${employeeB}/other/${randomUUID()}-a.pdf`)
    );
    const result = await clientB.from('expense_entries').insert(entryRow(ownDocument)).select('id');
    for (const row of result.data ?? []) trackRow('expense_entries', (row as { id: string }).id);
    expect(result.error).toBeNull();
    expect(outcomeOf(result)).toBe('changed');
  });

  it('shows no receipt link for an older entry that references another employee’s file', async () => {
    const key = await plant(BUCKET, `${userA}/${randomUUID()}-receipt.pdf`);
    const otherDocument = await mustInsert('documents', documentRow(employeeA, userA, key));
    const entryId = await mustInsert('expense_entries', entryRow(otherDocument));
    const preview = await previewFor(entryId);
    expect(preview.found).toBe(true);
    expect(preview.url).toBeNull();
  });

  it('shows no receipt link for an older document row that names another employee’s file', async () => {
    const key = await plant(BUCKET, `${userA}/${randomUUID()}-receipt.pdf`);
    const ownDocument = await mustInsert('documents', documentRow(employeeB, userB, key));
    const entryId = await mustInsert('expense_entries', entryRow(ownDocument));
    const preview = await previewFor(entryId);
    expect(preview.found).toBe(true);
    expect(preview.url).toBeNull();
  });

  it('control: an own document uploaded through the app and a logged request both succeed', async () => {
    const form = new FormData();
    form.append('file', new File([SECRET], 'receipt.pdf', { type: 'application/pdf' }));
    form.append('employeeId', employeeB);
    form.append('documentType', 'other');
    const uploaded = await call(documentUpload.POST as Handler, {}, { method: 'POST', form });
    expect(uploaded.status).toBe(201);
    const document = uploaded.json.data as { id: string; file_path: string };
    trackRow('documents', document.id);
    planted.push({ bucket: 'employee-documents', key: document.file_path });
    expect(document.file_path.startsWith(`${employeeB}/other/`)).toBe(true);

    const logged = await call(
      expenseLog.POST as Handler,
      {},
      {
        method: 'POST',
        body: {
          vendorName: 'key-binding-check',
          transactionDate: today,
          expenseType: 'software',
          totalAmount: 1,
          currency: 'USD',
          businessJustification: 'key-binding-check',
        },
      }
    );
    expect(logged.status).toBe(201);
    trackRow('expense_entries', (logged.json.data as { id: string }).id);
  });
});

describe('job application resume path', () => {
  it('refuses a direct insert from anonymous and plain authenticated users', async () => {
    const row = () => ({
      full_name: 'key-binding-check',
      email: `kb-${randomUUID()}@example.test`,
      cv_url: 'x',
      resume_url: `${randomUUID()}/resume.pdf`,
    });
    const results = await Promise.all(
      [anonClient(), clientB].map((client) =>
        client.from('job_applications').insert(row()).select('id')
      )
    );
    for (const result of results) {
      for (const created of result.data ?? [])
        trackRow('job_applications', (created as { id: string }).id);
    }
    // Neither role has an insert policy on this table (row-level security).
    for (const result of results) expectRefusal(result, RLS_POLICY);
  });
});

describe('ticket attachments', () => {
  it('refuses a file path that already belongs to another ticket attachment', async () => {
    const ticket = (submittedBy: string) =>
      mustInsert('tickets', {
        title: 'key-binding-check',
        description: 'key-binding-check',
        team: 'hr',
        category: 'other_hr',
        submitted_by: submittedBy,
      });
    const ticketA = await ticket(userA);
    const ticketB = await ticket(userB);

    const key = await plant('ticket-attachments', `${ticketA}/${randomUUID()}-note.pdf`);
    await mustInsert('ticket_attachments', {
      ticket_id: ticketA,
      uploaded_by: userA,
      file_name: 'note.pdf',
      file_path: key,
      file_size: 1,
      mime_type: 'application/pdf',
    });

    const result = await clientB
      .from('ticket_attachments')
      .insert({
        ticket_id: ticketB,
        uploaded_by: userB,
        file_name: 'note.pdf',
        file_path: key,
        file_size: 1,
        mime_type: 'application/pdf',
      })
      .select('id');
    for (const row of result.data ?? []) trackRow('ticket_attachments', (row as { id: string }).id);
    // An insert policy lets the owner add rows to their own ticket; the unique file path refuses.
    expectRefusal(result, UNIQUE_KEY);
  });
});

describe('key shapes written through the user session, and the service-role exemption', () => {
  const DOCUMENTS_BUCKET = 'employee-documents';
  const LOGS_BUCKET = 'associate-daily-log-attachments';
  const PROJECT_BUCKET = 'project-documentations';
  let internshipA = '';
  let internshipB = '';
  let projectB = '';
  let logDay = 10;

  const element = (filePath: unknown) => ({
    id: randomUUID(),
    fileName: 'proof.pdf',
    filePath,
    fileSize: 1,
    mimeType: 'application/pdf',
  });

  const documentRow = (filePath: string, extra: object = {}) => ({
    employee_id: employeeB,
    document_type: 'other',
    file_name: 'a.pdf',
    file_path: filePath,
    mime_type: 'application/pdf',
    uploaded_by: userB,
    created_by: userB,
    ...extra,
  });

  /** Writes a daily log through B's session with the given attachment elements. */
  async function sessionLog(attachments: Array<unknown>) {
    logDay += 1;
    const result = await clientB
      .from('intern_daily_logs')
      .insert({
        internship_id: internshipB,
        log_date: dayOffset(logDay),
        hours_worked: 1,
        tasks_completed: 'key-binding-check',
        status: 'draft',
        attachments,
      })
      .select('id');
    for (const row of result.data ?? []) trackRow('intern_daily_logs', (row as { id: string }).id);
    return result;
  }

  beforeAll(async () => {
    const make = (employeeId: string) =>
      mustInsert('internships', {
        employee_id: employeeId,
        start_date: today,
        end_date: today,
        department: 'key-binding-check',
      });
    internshipA = await make(employeeA);
    internshipB = await make(employeeB);
    projectB = await mustInsert('projects', {
      name: 'key-binding-check',
      lead_user_id: userB,
      created_by: userB,
      start_date: today,
      target_end_date: today,
    });
    cleanups.push(async () =>
      service.from('project_documentations').delete().eq('project_id', projectB)
    );
  });

  // 1) key shapes next to an own, otherwise valid prefix
  const shapes = (ownFolder: string, otherFolder: string) => [
    ['a trailing slash', `${ownFolder}/a.pdf/`],
    ['an empty segment', `${ownFolder}//a.pdf`],
    ['an empty segment and traversal', `${ownFolder}/a.pdf//../../${otherFolder}/x`],
  ];

  it.each(['a trailing slash', 'an empty segment', 'an empty segment and traversal'])(
    'refuses an intern log attachment key with %s',
    async (shape) => {
      const folder = `${internshipB}/${randomUUID()}`;
      const key = shapes(folder, internshipA).find(([name]) => name === shape)?.[1] as string;
      expectRefusal(await sessionLog([element(key)]), TRIGGER.internshipFolder);
    }
  );

  it.each(['a trailing slash', 'an empty segment', 'an empty segment and traversal'])(
    'refuses a project documentation file key with %s',
    async (shape) => {
      const folder = `${projectB}/${userB}`;
      const key = shapes(folder, randomUUID()).find(([name]) => name === shape)?.[1] as string;
      const result = await clientB
        .from('project_documentations')
        .insert({
          project_id: projectB,
          submitted_by: userB,
          documentation_type: 'file',
          content: key,
          file_name: 'a.pdf',
        })
        .select('id');
      for (const row of result.data ?? [])
        trackRow('project_documentations', (row as { id: string }).id);
      expectRefusal(result, REVOKED_PRIVILEGE);
    }
  );

  it.each(['a trailing slash', 'an empty segment', 'an empty segment and traversal'])(
    'refuses a document file path with %s',
    async (shape) => {
      const folder = `${employeeB}/other`;
      const key = shapes(folder, employeeA).find(([name]) => name === shape)?.[1] as string;
      const result = await clientB.from('documents').insert(documentRow(key)).select('id');
      for (const row of result.data ?? []) trackRow('documents', (row as { id: string }).id);
      expectRefusal(result, TRIGGER.documentFolder);
    }
  );

  // 2) the service role is exempt from the triggers; the routes still refuse the odd keys
  it('lets the service role store an odd daily log key, and the routes sign and remove nothing for it', async () => {
    const otherKey = await plant(LOGS_BUCKET, `${internshipA}/${randomUUID()}/proof.pdf`);
    const oddKey = `${internshipB}/${randomUUID()}/a.pdf//../../${otherKey}`;
    const logId = await mustInsert('intern_daily_logs', {
      internship_id: internshipB,
      log_date: dayOffset(40),
      hours_worked: 1,
      tasks_completed: 'key-binding-check',
      status: 'draft',
      attachments: [element(oddKey)],
    });
    const listed = await call(
      dailyLogAttachments.GET as Handler,
      { id: internshipB, logId },
      { method: 'GET' }
    );
    expect(listed.status).toBe(200);
    const rows = listed.json.data as Array<Json>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.signedUrl ?? null).toBeNull();
    const patched = await call(
      dailyLogs.PATCH as Handler,
      { id: internshipB },
      { method: 'PATCH', body: { logId, retainedAttachments: [] } }
    );
    expect(patched.status).toBe(200);
    expect(await survives(LOGS_BUCKET, otherKey)).toBe(true);
  });

  it('lets the service role store an odd project documentation key, and the routes sign and remove nothing for it', async () => {
    const otherKey = await plant(
      PROJECT_BUCKET,
      `${randomUUID()}/${userA}/${randomUUID()}-doc.pdf`
    );
    const oddKey = `${projectB}/${userB}/a.pdf//../../${otherKey}`;
    const rowId = await mustInsert('project_documentations', {
      project_id: projectB,
      submitted_by: userB,
      documentation_type: 'file',
      content: oddKey,
      file_name: 'a.pdf',
    });
    const listed = await call(
      projectDocumentation.GET as Handler,
      { id: projectB },
      { method: 'GET' }
    );
    expect(listed.status).toBe(200);
    const row = (listed.json.data as Array<Json>).find((item) => item.id === rowId);
    expect(row).toBeDefined();
    expect(row?.access_url ?? null).toBeNull();
    const removed = await call(
      projectDocumentation.DELETE as Handler,
      { id: projectB },
      { method: 'DELETE', url: `http://localhost/api/test?documentationId=${rowId}` }
    );
    expect(removed.status).toBe(200);
    expect(await survives(PROJECT_BUCKET, otherKey)).toBe(true);
  });

  it('lets the service role store an odd document key, and the invoice preview signs nothing for it', async () => {
    const otherKey = await plant(DOCUMENTS_BUCKET, `${employeeA}/other/${randomUUID()}-doc.pdf`);
    const oddKey = `${employeeB}/other/a.pdf//../../${otherKey}`;
    const documentId = await mustInsert('documents', documentRow(oddKey));
    const invoiceId = await mustInsert('invoices', {
      employee_id: employeeB,
      invoice_number: `kb-${randomUUID()}`,
      period_start: today,
      period_end: today,
      gross_amount: 1,
      net_amount: 1,
      status: 'draft',
      document_id: documentId,
      created_by: userB,
    });
    const preview = await call(
      invoiceDocument.GET as Handler,
      { id: invoiceId },
      { method: 'GET' }
    );
    expect(preview.status).toBe(404);
    expect(preview.json.url).toBeUndefined();
  });

  // 3) a session update of other columns is not blocked (an employee cannot update documents,
  //    so this uses an admin session on a row that already holds an older, odd key)
  it('lets a session update other columns of a row without re-checking its stored key', async () => {
    const oddKey = `${employeeB}/other/a.pdf//older`;
    const rowId = await mustInsert('documents', documentRow(oddKey));
    const notes = `note-${randomUUID()}`;
    const adminSession = (await signInAs('admin')).client;
    const result = await adminSession
      .from('documents')
      .update({ notes })
      .eq('id', rowId)
      .select('id');
    expect(outcomeOf(result)).toBe('changed');
    const { data: stored } = await service
      .from('documents')
      .select('notes, file_path')
      .eq('id', rowId)
      .single();
    expect(stored?.notes).toBe(notes);
    expect(stored?.file_path).toBe(oddKey);
  });

  it('refuses a session update that moves a document to an odd key', async () => {
    const rowId = await mustInsert(
      'documents',
      documentRow(`${employeeB}/other/${randomUUID()}-a.pdf`)
    );
    const adminSession = (await signInAs('admin')).client;
    const result = await adminSession
      .from('documents')
      .update({ file_path: `${employeeB}/other/a.pdf//../../${employeeA}/other/x` })
      .eq('id', rowId)
      .select('id');
    expectRefusal(result, TRIGGER.documentFolder);
  });

  // 4) malformed elements
  it('refuses an attachment list that contains a null element', async () => {
    expectRefusal(await sessionLog([null]), TRIGGER.attachmentShape);
  });

  it('refuses an attachment whose file path is not a string', async () => {
    expectRefusal(await sessionLog([element(5)]), TRIGGER.attachmentShape);
  });

  // 5) links are limited to web addresses
  it.each(['javascript:alert(1)', 'data:text/html,x'])(
    'refuses a link with the %s scheme',
    async (link) => {
      expectRefusal(await sessionLog([element(link)]), TRIGGER.internshipFolder);
    }
  );

  it('accepts a daily log with a valid file key and an https link through the user session', async () => {
    const validKey = `${internshipB}/${randomUUID()}/a.pdf`;
    const result = await sessionLog([element(validKey), element('https://example.test/doc')]);
    expect(result.error).toBeNull();
    expect(outcomeOf(result)).toBe('changed');
  });

  it('accepts an https link through the user session', async () => {
    expect(outcomeOf(await sessionLog([element('https://example.test/doc')]))).toBe('changed');
  });
});
