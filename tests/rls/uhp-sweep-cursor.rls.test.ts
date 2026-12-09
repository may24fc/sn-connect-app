import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UHP_SWEEP_CURSOR_PATH } from '../../apps/web/src/lib/storage/uhp-staging-sweep';
import { anonClient, serviceClient } from './local-supabase';

/**
 * The sweep cursor is privileged job state. Any authenticated user must be unable to
 * create or replace it, because the sweep trusts it as its resume point.
 */

const BUCKET = 'upload-staging';
const service = serviceClient();
const email = `rls-uhp-cursor-${randomUUID()}@example.com`;
const password = randomUUID();
let userId = '';

async function cursorText(): Promise<string | null> {
  const { data, error } = await service.storage.from(BUCKET).download(UHP_SWEEP_CURSOR_PATH);
  if (error || !data) return null;
  return data.text();
}

describe('UHP sweep cursor (local stack)', () => {
  beforeAll(async () => {
    const { data, error } = await service.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error || !data.user) throw error ?? new Error('createUser returned no user');
    userId = data.user.id;
  });

  afterAll(async () => {
    if (userId) await service.auth.admin.deleteUser(userId);
  });

  it('does not let an ordinary authenticated user create or replace the cursor', async () => {
    const client = anonClient();
    const signedIn = await client.auth.signInWithPassword({ email, password });
    expect(signedIn.error).toBeNull();

    const before = await cursorText();
    const forged = new Blob([JSON.stringify({ nextOffset: 999999 })], { type: 'application/json' });
    for (const upsert of [false, true]) {
      const { error } = await client.storage
        .from(BUCKET)
        .upload(UHP_SWEEP_CURSOR_PATH, forged, { upsert, contentType: 'application/json' });
      expect(error).not.toBeNull();
    }

    const after = await cursorText();
    expect(after).toBe(before);
    expect(after ?? '').not.toContain('999999');
  });
});
