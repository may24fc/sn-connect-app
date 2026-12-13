import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import { expect, test } from '../fixtures';

/**
 * `POST /api/ai/sources/upload` through real sessions and the real route handler (no API stubs).
 * Paths that end before anything is embedded: the access checks, the file validation, and the
 * .docx read in its resource-limited Worker. Embedding needs an embeddings key, so it is covered
 * by `tests/api/` with a mocked embedder.
 */

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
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
    test('a real .docx is read: too little text ends in error, not a 400', async ({
      page,
      loginAs,
    }) => {
      await loginAs('admin');
      // Fewer than 20 characters: the Worker reads it, then indexing stops before embeddings.
      const response = await page.request.post(
        '/api/ai/sources/upload',
        upload('short-note.docx', DOCX_MIME, await realDocx(['Short note']))
      );
      expect(response.status()).toBe(201);
      const { data } = (await response.json()) as { data: { id: string; status: string } };
      expect(data.status).toBe('error');
      // Soft-deletes the local source row; the stored file stays in local Storage.
      expect((await page.request.delete(`/api/ai/sources/${data.id}`)).status()).toBe(200);
    });

    test('one element with 120,000 attributes is stopped at the 20 s deadline, nothing stored', async ({
      page,
      loginAs,
    }) => {
      await loginAs('admin');
      // Quadratic in xmldom: 60,000 attributes still finish in about 17 s; twice that cannot.
      const attributes = Array.from({ length: 120_000 }, (_, i) => `a${i}="1"`).join(' ');
      const startedAt = Date.now();
      const response = await page.request.post('/api/ai/sources/upload', {
        ...upload('flood.docx', DOCX_MIME, await docxWithBody(`<w:p ${attributes}/>`)),
        timeout: 60_000,
      });
      expect(response.status()).toBe(400);
      expect((await response.json()).error).toMatch(/could not be read/);
      // Stopped at the route's 20 s deadline, not left to run.
      expect(Date.now() - startedAt).toBeLessThan(30_000);
    });

    test('a 4 MiB element flood is stopped at the heap cap, nothing stored', async ({
      page,
      loginAs,
    }) => {
      await loginAs('admin');
      const response = await page.request.post('/api/ai/sources/upload', {
        ...upload('elements.docx', DOCX_MIME, await docxWithBody('<a/>'.repeat(1024 * 1024))),
        timeout: 60_000,
      });
      expect(response.status()).toBe(400);
      expect((await response.json()).error).toMatch(/could not be read/);
    });
  });
});
