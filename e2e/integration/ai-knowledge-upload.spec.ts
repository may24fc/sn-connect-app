import { randomUUID } from 'node:crypto';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { expect, test } from '../fixtures';

/**
 * `POST /api/ai/sources/upload` through real sessions and the real route handler (no API stubs).
 * Paths that end before anything is embedded: the access checks, the file validation, and the
 * .docx read in its resource-limited Worker. Embedding needs an embeddings key, so it is covered
 * by `tests/api/` with a mocked embedder.
 */

const local = loadLocalSupabaseEnv();
/** Local service-role client, only to check for and remove what the route stored. */
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const BUCKET = 'ai-knowledge';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** A file name no other run uses, so what the route stored can be found by it. */
const uniqueName = (stem: string) => `${stem}-${randomUUID().slice(0, 8)}.docx`;

/** Source rows and stored objects for a file name (the route keeps the name's safe characters). */
async function storedFor(fileName: string) {
  const { data: rows, error } = await service
    .from('knowledge_sources')
    .select('id, file_path')
    .eq('file_name', fileName);
  if (error) throw new Error(`knowledge_sources lookup failed: ${error.code}`);
  const { data: objects, error: listError } = await service.storage
    .from(BUCKET)
    // Stored names are `<timestamp>_<file name>`, and `search` only matches a prefix, so this
    // lists the newest objects and matches the end of the name.
    .list('knowledge-sources/docx', {
      limit: 1000,
      sortBy: { column: 'created_at', order: 'desc' },
    });
  if (listError) throw new Error('storage list failed');
  return {
    rows: rows ?? [],
    objects: (objects ?? []).filter((o) => o.name.endsWith(`_${fileName}`)),
  };
}

/** Hard-deletes the rows and objects a test created (DELETE on the route only soft-deletes). */
async function removeStored(fileName: string) {
  const { rows, objects } = await storedFor(fileName);
  const ids = rows.map((row) => row.id);
  if (ids.length > 0) {
    await service.from('knowledge_embeddings').delete().in('source_id', ids);
    await service.from('knowledge_sources').delete().in('id', ids);
  }
  const paths = [
    ...rows.map((row) => row.file_path).filter((path): path is string => Boolean(path)),
    ...objects.map((o) => `knowledge-sources/docx/${o.name}`),
  ];
  if (paths.length > 0) await service.storage.from(BUCKET).remove([...new Set(paths)]);
}
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

async function realDocx(paragraphs: Array<string>): Promise<Buffer> {
  const doc = new Document({ sections: [{ children: paragraphs.map((t) => new Paragraph(t)) }] });
  return Packer.toBuffer(doc);
}

/** A real .docx whose document.xml is replaced, so the parser reaches the hostile XML. */
async function docxWithBody(body: string): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await realDocx(['placeholder']));
  zip.file(
    'word/document.xml',
    `<?xml version="1.0"?><w:document ${W_NS}><w:body>${body}</w:body></w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
test.describe('knowledge upload route', { tag: '@real-stack' }, () => {
  const upload = (name: string, mimeType: string, content: Buffer | string) => ({
    multipart: {
      file: { name, mimeType, buffer: Buffer.from(content) },
      title: 'E2E validation fixture',
    },
  });

  test('anonymous requests are rejected', async ({ request }) => {
    const response = await request.post(
      '/api/ai/sources/upload',
      upload('policy.txt', 'text/plain', 'Aurora Cafe leave policy for the harbour branch.')
    );
    expect(response.status()).toBe(401);
  });

  test('an employee is denied before the file is looked at', async ({ page, loginAs }) => {
    await loginAs('employee');
    const response = await page.request.post(
      '/api/ai/sources/upload',
      upload('policy.txt', 'text/plain', 'Aurora Cafe leave policy for the harbour branch.')
    );
    expect(response.status()).toBe(403);
  });

  test('an admin cannot upload a legacy .doc and is told to save it as .docx', async ({
    page,
    loginAs,
  }) => {
    await loginAs('admin');
    const response = await page.request.post(
      '/api/ai/sources/upload',
      upload('old-policy.doc', 'application/msword', 'legacy binary word bytes')
    );
    expect(response.status()).toBe(400);
    expect((await response.json()).error).toMatch(/save it as \.docx/);
  });

  test('an admin cannot upload ZIP bytes under a .txt name', async ({ page, loginAs }) => {
    await loginAs('admin');
    const response = await page.request.post(
      '/api/ai/sources/upload',
      upload('notes.txt', 'text/plain', 'PK\u0003\u0004\u0014\u0000 pretend archive')
    );
    expect(response.status()).toBe(400);
  });

  test.describe('Word files are read in an isolated Worker', () => {
    const created: Array<string> = [];
    test.afterEach(async () => {
      for (const fileName of created.splice(0)) await removeStored(fileName);
    });

    test('a real .docx is read: too little text ends in error, not a 400', async ({
      page,
      loginAs,
    }) => {
      await loginAs('admin');
      const fileName = uniqueName('short-note');
      created.push(fileName);
      // Fewer than 20 characters: the Worker reads it, then indexing stops before embeddings.
      const response = await page.request.post(
        '/api/ai/sources/upload',
        upload(fileName, DOCX_MIME, await realDocx(['Short note']))
      );
      expect(response.status()).toBe(201);
      const { data } = (await response.json()) as { data: { status: string } };
      expect(data.status).toBe('error');
      const stored = await storedFor(fileName);
      expect(stored.rows).toHaveLength(1);
      expect(stored.objects).toHaveLength(1);
    });

    test('a crafted attribute flood is refused with a 400 within the deadline, storing nothing', async ({
      page,
      loginAs,
    }) => {
      await loginAs('admin');
      const fileName = uniqueName('flood');
      created.push(fileName);
      // Quadratic in xmldom: 60,000 attributes still finish in about 17 s; twice that cannot.
      const attributes = Array.from({ length: 120_000 }, (_, i) => `a${i}="1"`).join(' ');
      const body = await docxWithBody(`<w:p ${attributes}/>`);

      const startedAt = Date.now();
      const response = await page.request.post('/api/ai/sources/upload', {
        ...upload(fileName, DOCX_MIME, body),
        timeout: 90_000,
      });
      const elapsed = Date.now() - startedAt;

      expect(response.status()).toBe(400);
      expect((await response.json()).error).toMatch(/could not be read/);
      // The route's deadline is 20 s; the rest is headroom for a slow CI machine.
      expect(elapsed).toBeLessThan(60_000);
      expect(await storedFor(fileName)).toEqual({ rows: [], objects: [] });
    });

    test('a crafted element flood is refused with a 400, storing nothing', async ({
      page,
      loginAs,
    }) => {
      await loginAs('admin');
      const fileName = uniqueName('elements');
      created.push(fileName);
      const body = await docxWithBody('<a/>'.repeat(1024 * 1024));

      const response = await page.request.post('/api/ai/sources/upload', {
        ...upload(fileName, DOCX_MIME, body),
        timeout: 90_000,
      });

      expect(response.status()).toBe(400);
      expect((await response.json()).error).toMatch(/could not be read/);
      expect(await storedFor(fileName)).toEqual({ rows: [], objects: [] });
    });
  });
});
