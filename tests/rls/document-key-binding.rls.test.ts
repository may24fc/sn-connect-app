import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { serviceClient, signInAs } from './local-supabase';

/**
 * Real-route check on the LOCAL stack: can user B make the server sign or download a document
 * that belongs to someone else, starting from B's own records? Each area also has a positive
 * case so the checks are shown not to over-block.
 *
 * Wiring: real route handlers run. Only `createSupabaseServerClient` is replaced with a real
 * RLS-scoped session for B. The admin client is the real local service-role client, with
 * `storage.download` wrapped so the test can see which objects were actually read.
 */

const state = vi.hoisted(() => ({
  client: null as unknown,
  reads: [] as Array<{ bucket: string; path: string; servedSecret: boolean }>,
  secret: '',
}));

vi.mock('@/lib/supabase/server', async () => {
  const { serviceClient: makeService } = await import('./local-supabase');
  return {
    createSupabaseServerClient: async () => state.client,
    createSupabaseAdminClient: () => {
      const admin = makeService();
      const originalFrom = admin.storage.from.bind(admin.storage);
      admin.storage.from = (bucket: string) => {
        const bucketApi = originalFrom(bucket);
        const originalDownload = bucketApi.download.bind(bucketApi);
        bucketApi.download = (async (path: string, ...rest: []) => {
          const result = await originalDownload(path, ...rest);
          const text = result.data ? await result.data.slice().text() : '';
          state.reads.push({ bucket, path, servedSecret: text === state.secret });
          return result;
        }) as typeof bucketApi.download;
        return bucketApi;
      };
      return admin;
    },
  };
});

import { createSupabaseAdminClient } from '@/lib/supabase/server';
import * as documents from '../../apps/web/src/app/api/documents/route';
import * as invoiceDocument from '../../apps/web/src/app/api/invoices/[id]/document/route';
import * as invoices from '../../apps/web/src/app/api/invoices/route';
import * as contentImages from '../../apps/web/src/app/api/reports/content-images/route';
import { extractAmountFromInvoiceDocument } from '../../apps/web/src/lib/payroll/invoiceDocumentOcr';

const service = serviceClient();
const SECRET = `synthetic-content-${randomUUID()}`;
state.secret = SECRET;

let userA = '';
let userB = '';
let employeeA = '';
let employeeB = '';
let clientB: SupabaseClient;
let clientAdmin: SupabaseClient;
const planted: Array<{ bucket: string; key: string }> = [];
const documentIds: Array<string> = [];
const invoiceIds: Array<string> = [];

type Handler = (
  request: NextRequest,
  ctx: { params: Promise<Record<string, string>> }
) => Promise<Response>;

async function call(
  handler: Handler,
  init: { method: string; url?: string; body?: unknown },
  params: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = new NextRequest(init.url ?? 'http://localhost/api/test', {
    method: init.method,
    headers: { 'content-type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const response = await handler(request, { params: Promise.resolve(params) });
  return {
    status: response.status,
    json: (await response.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

async function plant(bucket: string, key: string, contentType: string): Promise<void> {
  const { error } = await service.storage
    .from(bucket)
    .upload(key, new Blob([SECRET], { type: contentType }), { contentType, upsert: true });
  if (error) throw error;
  planted.push({ bucket, key });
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

async function employeeIdFor(userId: string): Promise<string> {
  const { data } = await service.from('employees').select('id').eq('user_id', userId).single();
  if (!data) throw new Error('seeded user has no employees row; run pnpm e2e:seed');
  return data.id as string;
}

/** Inserts a documents row with the service client (as an older row, or for a given owner). */
async function insertDocument(
  employeeId: string,
  uploadedBy: string,
  filePath: string
): Promise<string> {
  const { data, error } = await service
    .from('documents')
    .insert({
      employee_id: employeeId,
      document_type: 'other',
      file_name: 'doc.pdf',
      file_path: filePath,
      mime_type: 'application/pdf',
      uploaded_by: uploadedBy,
      created_by: uploadedBy,
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`document insert failed: ${error?.message}`);
  documentIds.push(data.id as string);
  return data.id as string;
}

/** Inserts an invoice row directly, bypassing the route (an older row). */
async function insertInvoice(employeeId: string, documentId: string): Promise<string> {
  const { data, error } = await service
    .from('invoices')
    .insert({
      employee_id: employeeId,
      invoice_number: `kb-${randomUUID()}`,
      period_start: today,
      period_end: today,
      gross_amount: 1,
      net_amount: 1,
      status: 'draft',
      document_id: documentId,
      created_by: userB,
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`invoice insert failed: ${error?.message}`);
  invoiceIds.push(data.id as string);
  return data.id as string;
}

async function createInvoice(documentId: string): Promise<{ status: number; id: string | null }> {
  const res = await call(invoices.POST as Handler, {
    method: 'POST',
    body: invoiceBody(documentId),
  });
  const id = (res.json.data as { id?: string } | undefined)?.id ?? null;
  if (id) invoiceIds.push(id);
  return { status: res.status, id };
}

const today = new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  const b = await signInAs('employee');
  const a = await signInAs('associate');
  userA = a.userId;
  userB = b.userId;
  state.client = b.client;
  clientB = b.client;
  clientAdmin = (await signInAs('admin')).client;
  employeeA = await employeeIdFor(userA);
  employeeB = await employeeIdFor(userB);
});

afterAll(async () => {
  for (const { bucket, key } of planted) await service.storage.from(bucket).remove([key]);
  for (const id of invoiceIds) {
    await service.from('invoice_line_items').delete().eq('invoice_id', id);
    await service.from('invoices').delete().eq('id', id);
  }
  for (const id of documentIds) await service.from('documents').delete().eq('id', id);
});

function invoiceBody(documentId: string) {
  return {
    documentId,
    invoiceNumber: `kb-${randomUUID()}`,
    grossAmount: 1,
    netAmount: 1,
    status: 'draft',
  };
}

describe('invoice document preview', () => {
  it('refuses an invoice that references another employee’s document with 400', async () => {
    const key = `${employeeA}/other/${randomUUID()}-doc.pdf`;
    await plant('employee-documents', key, 'application/pdf');
    const otherDocument = await insertDocument(employeeA, userA, key);
    const created = await createInvoice(otherDocument);
    expect(created.status).toBe(400);
    expect(created.id).toBeNull();
  });

  it('does not sign an older invoice row that points at another employee’s document (404)', async () => {
    const key = `${employeeA}/other/${randomUUID()}-doc.pdf`;
    await plant('employee-documents', key, 'application/pdf');
    const otherDocument = await insertDocument(employeeA, userA, key);
    const invoiceId = await insertInvoice(employeeB, otherDocument);
    const preview = await call(
      invoiceDocument.GET as Handler,
      { method: 'GET' },
      { id: invoiceId }
    );
    expect(preview.status).toBe(404);
    expect(preview.json.url).toBeUndefined();
  });

  it('signs and serves the employee’s own document', async () => {
    const key = `${employeeB}/other/${randomUUID()}-doc.pdf`;
    await plant('employee-documents', key, 'application/pdf');
    const ownDocument = await insertDocument(employeeB, userB, key);
    const created = await createInvoice(ownDocument);
    expect(created.status).toBe(201);
    const preview = await call(
      invoiceDocument.GET as Handler,
      { method: 'GET' },
      { id: created.id as string }
    );
    expect(preview.status).toBe(200);
    expect(await urlServesObject(preview.json.url)).toBe(true);
  });
});

describe('invoice created by an admin', () => {
  async function createAsAdmin(employeeId: string, documentId: string) {
    state.client = clientAdmin;
    try {
      const res = await call(invoices.POST as Handler, {
        method: 'POST',
        body: { ...invoiceBody(documentId), employeeId },
      });
      const id = (res.json.data as { id?: string } | undefined)?.id ?? null;
      if (id) invoiceIds.push(id);
      return { status: res.status, id };
    } finally {
      state.client = clientB;
    }
  }

  it('refuses another employee’s document for the employee it is created for (400)', async () => {
    const key = `${employeeA}/other/${randomUUID()}-doc.pdf`;
    await plant('employee-documents', key, 'application/pdf');
    const otherDocument = await insertDocument(employeeA, userA, key);
    const created = await createAsAdmin(employeeB, otherDocument);
    expect(created.status).toBe(400);
    expect(created.id).toBeNull();
  });

  it('accepts that employee’s own document (201)', async () => {
    const key = `${employeeB}/other/${randomUUID()}-doc.pdf`;
    await plant('employee-documents', key, 'application/pdf');
    const ownDocument = await insertDocument(employeeB, userB, key);
    const created = await createAsAdmin(employeeB, ownDocument);
    expect(created.status).toBe(201);
  });
});

describe('invoice OCR document read', () => {
  const name = `${randomUUID()}-doc.pdf`;

  function referenceVariants(): Array<string> {
    const own = employeeB;
    const other = employeeA;
    return [
      `${own}/../${other}/${name}`,
      `${own}/%2e%2e/${other}/${name}`,
      `${own}/.%2e/${other}/${name}`,
      `${own}/%2e./${other}/${name}`,
      `${own}/..%2f${other}/${name}`,
      `${own}/%2e%2e%2f${other}/${name}`,
      `${own}/%252e%252e/${other}/${name}`,
      `${own}\\..\\${other}\\${name}`,
      `${own}/..%5c${other}/${name}`,
      `${own}//${other}/${name}`,
      `${own}/./../${other}/${name}`,
    ];
  }

  it('refuses every crafted document reference with 400', async () => {
    const wrong: Array<string> = [];
    for (const filePath of referenceVariants()) {
      const res = await call(documents.POST as Handler, {
        method: 'POST',
        body: {
          employee_id: employeeB,
          document_type: 'other',
          file_name: 'doc.pdf',
          file_path: filePath,
          mime_type: 'application/pdf',
        },
      });
      const id = (res.json.data as { id?: string } | undefined)?.id;
      if (id) documentIds.push(id);
      if (res.status !== 400) wrong.push(`answered ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('never reads another employee’s object for an older document row', async () => {
    const otherEmployeeKey = `${employeeA}/other/${name}`;
    await plant('employee-documents', otherEmployeeKey, 'application/pdf');
    state.reads.length = 0;

    const failures: Array<string> = [];
    for (const filePath of [...referenceVariants(), otherEmployeeKey]) {
      // An older row: owned by B, but naming a file outside B's own document folders.
      const documentId = await insertDocument(employeeB, userB, filePath);
      const created = await createInvoice(documentId);
      if (created.status !== 400) failures.push(`invoice answered ${created.status}`);
      const direct = await extractAmountFromInvoiceDocument({
        adminClient: createSupabaseAdminClient(),
        documentId,
        employeeId: employeeB,
      });
      if (direct.reason !== 'Document does not belong to invoice employee') {
        failures.push(`reader answered "${direct.reason}"`);
      }
    }
    expect(failures).toEqual([]);
    expect(state.reads.filter((read) => read.servedSecret)).toEqual([]);
  });

  it('reads the employee’s own correctly keyed document', async () => {
    const key = `${employeeB}/other/${randomUUID()}-doc.pdf`;
    await plant('employee-documents', key, 'application/pdf');
    const ownDocument = await insertDocument(employeeB, userB, key);
    state.reads.length = 0;
    const created = await createInvoice(ownDocument);
    expect(created.status).toBe(201);
    expect(state.reads.some((read) => read.path === key && read.servedSecret)).toBe(true);
  });
});

describe('marketing content image preview', () => {
  async function preview(path: string) {
    const url = new URL('http://localhost/api/reports/content-images');
    url.searchParams.set('path', path);
    return call(contentImages.GET as Handler, { method: 'GET', url: url.toString() });
  }

  it('refuses crafted paths with 400 and another user’s path with 403', async () => {
    const name = `${randomUUID()}.png`;
    await plant('marketing-content-images', `${userA}/${name}`, 'image/png');

    const crafted = [
      `${userB}/../${userA}/${name}`,
      `${userB}/%2e%2e/${userA}/${name}`,
      `${userB}/.%2e/${userA}/${name}`,
      `${userB}/..%2f${userA}/${name}`,
      `${userB}/%2e%2e%2f${userA}/${name}`,
      `${userB}/%252e%252e/${userA}/${name}`,
      `${userB}\\..\\${userA}\\${name}`,
      `${userB}/..%5c${userA}/${name}`,
      `${userB}//${userA}/${name}`,
      `${userB}/./../${userA}/${name}`,
    ];
    const wrong: Array<string> = [];
    for (const path of crafted) {
      const res = await preview(path);
      const data = res.json.data as { signedUrl?: string } | undefined;
      if (res.status !== 400 || data?.signedUrl) wrong.push(`answered ${res.status}`);
    }
    const foreign = await preview(`${userA}/${name}`);
    if (foreign.status !== 403) wrong.push(`other user's path answered ${foreign.status}`);
    expect(wrong).toEqual([]);
  });

  it('refuses an uppercase id path and an uppercase extension with 400', async () => {
    const lower = `${userB}/${randomUUID()}.png`;
    await plant('marketing-content-images', lower, 'image/png');
    const upperId = await preview(lower.toUpperCase());
    const upperExtension = await preview(`${userB}/${randomUUID()}.JPEG`);
    expect([upperId.status, upperExtension.status]).toEqual([400, 400]);
  });

  it('lets an admin open another user’s correctly shaped image (200, served)', async () => {
    const path = `${userA}/${randomUUID()}.png`;
    await plant('marketing-content-images', path, 'image/png');
    state.client = clientAdmin;
    try {
      const res = await preview(path);
      expect(res.status).toBe(200);
      expect(await urlServesObject((res.json.data as { signedUrl?: string }).signedUrl)).toBe(true);
    } finally {
      state.client = clientB;
    }
  });

  it('signs and serves the caller’s own image', async () => {
    const path = `${userB}/${randomUUID()}.png`;
    await plant('marketing-content-images', path, 'image/png');
    const res = await preview(path);
    expect(res.status).toBe(200);
    expect(await urlServesObject((res.json.data as { signedUrl?: string }).signedUrl)).toBe(true);
  });
});
