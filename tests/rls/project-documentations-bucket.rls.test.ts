import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient } from './local-supabase';

/**
 * project-documentations is server-only: the app reads and writes it through the
 * service-role client after authorizing the project. A signed-in user with no
 * relation to the object must not list, download, upload over, or delete it.
 */

const BUCKET = 'project-documentations';
const service = serviceClient();
const email = `rls-project-docs-${randomUUID()}@example.com`;
const password = randomUUID();
const objectPath = `${randomUUID()}/${randomUUID()}-doc.txt`;
const original = 'original-content';
let userId = '';

async function objectText(): Promise<string | null> {
  const { data, error } = await service.storage.from(BUCKET).download(objectPath);
  if (error || !data) return null;
  return data.text();
}

describe('project-documentations bucket (local stack)', () => {
  beforeAll(async () => {
    const { data, error } = await service.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error || !data.user) throw error ?? new Error('createUser returned no user');
    userId = data.user.id;

    const upload = await service.storage
      .from(BUCKET)
      .upload(objectPath, new Blob([original], { type: 'text/plain' }), {
        contentType: 'text/plain',
      });
    if (upload.error) throw upload.error;
  });

  afterAll(async () => {
    await service.storage.from(BUCKET).remove([objectPath]);
    if (userId) await service.auth.admin.deleteUser(userId);
  });

  it('denies an unrelated authenticated user every direct storage operation', async () => {
    const client = anonClient();
    const signedIn = await client.auth.signInWithPassword({ email, password });
    expect(signedIn.error).toBeNull();

    const folder = objectPath.split('/')[0];
    const listed = await client.storage.from(BUCKET).list(folder);
    expect(listed.data ?? []).toHaveLength(0);

    const downloaded = await client.storage.from(BUCKET).download(objectPath);
    expect(downloaded.data).toBeNull();

    const signed = await client.storage.from(BUCKET).createSignedUrl(objectPath, 60);
    expect(signed.data).toBeNull();

    const overwrite = await client.storage
      .from(BUCKET)
      .upload(objectPath, new Blob(['forged'], { type: 'text/plain' }), {
        upsert: true,
        contentType: 'text/plain',
      });
    expect(overwrite.error).not.toBeNull();

    const fresh = await client.storage
      .from(BUCKET)
      .upload(`${folder}/${randomUUID()}-new.txt`, new Blob(['x'], { type: 'text/plain' }), {
        contentType: 'text/plain',
      });
    expect(fresh.error).not.toBeNull();

    await client.storage.from(BUCKET).remove([objectPath]);
    expect(await objectText()).toBe(original);
  });
});
