import { expect, test } from '../fixtures';

/**
 * `POST /api/ai/sources/upload` through real sessions and the real route handler (no API stubs).
 * Only paths that end before anything is stored or embedded: the access checks and the file
 * validation. Indexing needs an embeddings key, so it is covered by `tests/api/` with a mocked
 * embedder.
 */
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
});
