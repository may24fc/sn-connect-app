import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// `_lib` keeps its real `canWriteUhp` / `readUhpScreenshot`; only the auth lookup is replaced.
vi.mock('../../apps/web/src/app/api/uhp/_lib', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../apps/web/src/app/api/uhp/_lib')>()),
  requireUhpModule: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
  createSupabaseAdminClient: vi.fn(),
}));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { aiDocumentExtraction: { name: 'ai-document-extraction' } },
  enforceRateLimit: vi.fn(async () => null),
}));
vi.mock('@/lib/storage/upload-staging.server', () => ({
  resolveStagedFormData: vi.fn(async (formData: FormData) => formData),
}));
vi.mock('@hr-portal/ai', () => ({ extractContactFromImage: vi.fn() }));

import { enforceRateLimit } from '@/lib/api/rate-limit';
import { extractContactFromImage } from '@hr-portal/ai';
import { requireUhpModule } from '../../apps/web/src/app/api/uhp/_lib';
import { canWriteUhp } from '../../apps/web/src/app/api/uhp/_lib';
import { POST as postActivity } from '../../apps/web/src/app/api/uhp/clients/[id]/activities/route';
import { DELETE as deleteAttachment } from '../../apps/web/src/app/api/uhp/clients/[id]/attachments/[attachmentId]/route';
import { POST as postAttachment } from '../../apps/web/src/app/api/uhp/clients/[id]/attachments/route';
import { POST as postNote } from '../../apps/web/src/app/api/uhp/clients/[id]/notes/route';
import {
  DELETE as deleteClient,
  GET as getClient,
  PATCH as patchClient,
} from '../../apps/web/src/app/api/uhp/clients/[id]/route';
import { POST as extractContact } from '../../apps/web/src/app/api/uhp/clients/extract-contact/route';
import {
  GET as listClients,
  POST as postClient,
} from '../../apps/web/src/app/api/uhp/clients/route';

const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const ATTACHMENT_ID = '22222222-2222-4222-8222-222222222222';

/** Any query-builder chain; awaiting it resolves to an empty successful result. */
function queryProxy(calls: Array<string>, path = 'admin'): unknown {
  const target = () => undefined;
  return new Proxy(target, {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve: (value: unknown) => void) => resolve({ data: [], error: null, count: 0 });
      }
      return queryProxy(calls, `${path}.${String(prop)}`);
    },
    apply() {
      calls.push(path);
      return queryProxy(calls, path);
    },
  });
}

type Persona = {
  label: string;
  role: string;
  workspaceAccessLevel: 'read' | 'write' | null;
  grantedModules: Array<string>;
};

const READ_ONLY: Array<Persona> = [
  {
    label: 'workspace_user (read)',
    role: 'workspace_user',
    workspaceAccessLevel: 'read',
    grantedModules: ['client_tracker'],
  },
  {
    label: 'workspace_user (no grant level)',
    role: 'workspace_user',
    workspaceAccessLevel: null,
    grantedModules: ['client_tracker'],
  },
];
const CAN_WRITE: Array<Persona> = [
  {
    label: 'workspace_user (write)',
    role: 'workspace_user',
    workspaceAccessLevel: 'write',
    grantedModules: ['client_tracker'],
  },
  { label: 'admin', role: 'admin', workspaceAccessLevel: null, grantedModules: [] },
  { label: 'super_admin', role: 'super_admin', workspaceAccessLevel: null, grantedModules: [] },
  {
    label: 'granted associate',
    role: 'associate',
    workspaceAccessLevel: null,
    grantedModules: ['client_tracker'],
  },
];

function setup(persona: Persona) {
  const dbCalls: Array<string> = [];
  const admin = queryProxy(dbCalls);
  vi.mocked(requireUhpModule).mockResolvedValue({
    ok: true,
    context: {
      admin,
      supabase: queryProxy(dbCalls, 'supabase'),
      userId: 'user-1',
      role: persona.role,
      grantedModules: persona.grantedModules,
      workspaceAccessLevel: persona.workspaceAccessLevel,
    },
  } as never);
  return { dbCalls };
}

function json(method: string, body: Record<string, unknown> = {}) {
  return new NextRequest('http://localhost/api/uhp/clients', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Counts reads of the request body, so tests can prove the guard runs before any parsing. */
const readFormData = vi.fn();

/**
 * An upload request whose `formData()` returns a prebuilt form. Serialising and re-parsing a real
 * multipart body mixes jsdom's `File`/`FormData` with Node's undici `Request`, which is slow or
 * hangs on some runners (CI timed out at 10s); the handlers only need the parsed form.
 */
function upload() {
  const formData = new FormData();
  const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
  // jsdom's File has no arrayBuffer(); the attachment handler reads it after the guard.
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(3) });
  formData.set('file', file);
  const request = new NextRequest('http://localhost/api/uhp/clients', { method: 'POST' });
  Object.defineProperty(request, 'formData', {
    value: async () => {
      readFormData();
      return formData;
    },
  });
  return request;
}

const idParams = { params: Promise.resolve({ id: CLIENT_ID }) };

const WRITE_HANDLERS: Array<{ name: string; call: () => Promise<Response> }> = [
  { name: 'POST /clients', call: () => postClient(json('POST', { name: 'Ada Lovelace' })) },
  {
    name: 'PATCH /clients/[id]',
    call: () => patchClient(json('PATCH', { status: 'Client' }), idParams),
  },
  { name: 'DELETE /clients/[id]', call: () => deleteClient(json('DELETE'), idParams) },
  {
    name: 'POST /clients/[id]/activities',
    call: () => postActivity(json('POST', { title: 'Call' }), idParams),
  },
  {
    name: 'POST /clients/[id]/notes',
    call: () => postNote(json('POST', { title: 'Note' }), idParams),
  },
  { name: 'POST /clients/[id]/attachments', call: () => postAttachment(upload(), idParams) },
  {
    name: 'DELETE /clients/[id]/attachments/[attachmentId]',
    call: () =>
      deleteAttachment(json('DELETE'), {
        params: Promise.resolve({ id: CLIENT_ID, attachmentId: ATTACHMENT_ID }),
      }),
  },
  { name: 'POST /clients/extract-contact', call: () => extractContact(upload()) },
];

describe('canWriteUhp', () => {
  it('is false only for a workspace_user without write access', () => {
    for (const persona of READ_ONLY) expect(canWriteUhp(persona)).toBe(false);
    for (const persona of CAN_WRITE) expect(canWriteUhp(persona)).toBe(true);
    expect(canWriteUhp({ role: null, workspaceAccessLevel: null })).toBe(true);
  });
});

// The 30s timeout is only a backstop for a cold runner; the module imports above are hoisted and
// each route is loaded once per file, not per test.
describe('UHP write handlers for read-only workspace users', { timeout: 30_000 }, () => {
  beforeEach(() => vi.clearAllMocks());

  for (const handler of WRITE_HANDLERS) {
    describe(handler.name, () => {
      for (const persona of READ_ONLY) {
        it(`returns 403 for ${persona.label} before any database, storage, AI or rate-limit call`, async () => {
          const { dbCalls } = setup(persona);
          const response = await handler.call();

          expect(response.status).toBe(403);
          expect(await response.json()).toEqual({ error: 'Forbidden' });
          expect(dbCalls).toEqual([]);
          expect(enforceRateLimit).not.toHaveBeenCalled();
          expect(readFormData).not.toHaveBeenCalled();
          expect(extractContactFromImage).not.toHaveBeenCalled();
        });
      }

      for (const persona of CAN_WRITE) {
        it(`is not blocked by the read-only check for ${persona.label}`, async () => {
          setup(persona);
          const response = await handler.call();
          expect(response.status).not.toBe(403);
        });
      }
    });
  }

  it('records database calls for writers, so the empty-call assertion above is meaningful', async () => {
    const { dbCalls } = setup(CAN_WRITE[1] as Persona);
    await postClient(json('POST', { name: 'Ada Lovelace' }));
    expect(dbCalls.length).toBeGreaterThan(0);
  });

  it('still charges the extraction rate limit for users who can write', async () => {
    setup(CAN_WRITE[0] as Persona);
    await extractContact(upload());
    expect(enforceRateLimit).toHaveBeenCalledTimes(1);
  });
});

describe('UHP read handlers for read-only workspace users', () => {
  beforeEach(() => vi.clearAllMocks());

  for (const persona of READ_ONLY) {
    it(`GET /clients still lists clients for ${persona.label}`, async () => {
      setup(persona);
      const response = await listClients(
        new NextRequest('http://localhost/api/uhp/clients', { method: 'GET' })
      );
      expect(response.status).toBe(200);
    });

    it(`GET /clients/[id] still returns the client for ${persona.label}`, async () => {
      setup(persona);
      const response = await getClient(
        new NextRequest(`http://localhost/api/uhp/clients/${CLIENT_ID}`),
        idParams
      );
      expect(response.status).toBe(200);
    });
  }
});
