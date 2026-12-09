import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serviceClient, signInAs } from './local-supabase';

/**
 * Direct storage access to the project-documentations bucket by a user with no relation to the
 * project, on the LOCAL stack. The user acts through their own session; objects, users' projects
 * and cleanup use the service client. Nothing here depends on application code.
 */

const BUCKET = 'project-documentations';
const service = serviceClient();
const SECRET = `synthetic-content-${randomUUID()}`;
const today = new Date().toISOString().slice(0, 10);

let userA = '';
let userB = '';
let clientB: SupabaseClient;
let otherProject = '';
let otherKey = '';
const createdKeys: Array<string> = [];

async function survives(key: string): Promise<boolean> {
  const { data, error } = await service.storage.from(BUCKET).download(key);
  return !error && data !== null && (await data.text()) === SECRET;
}

beforeAll(async () => {
  const [a, b] = await Promise.all([signInAs('associate'), signInAs('employee')]);
  userA = a.userId;
  userB = b.userId;
  clientB = b.client;

  const { data, error } = await service
    .from('projects')
    .insert({
      name: 'bucket-access-check',
      lead_user_id: userA,
      created_by: userA,
      start_date: today,
      target_end_date: today,
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`project insert failed: ${error?.message}`);
  otherProject = data.id as string;

  otherKey = `${otherProject}/${userA}/${randomUUID()}-doc.pdf`;
  const { error: uploadError } = await service.storage
    .from(BUCKET)
    .upload(otherKey, new Blob([SECRET], { type: 'application/pdf' }), {
      contentType: 'application/pdf',
    });
  if (uploadError) throw uploadError;
  createdKeys.push(otherKey);
});

afterAll(async () => {
  if (createdKeys.length > 0) await service.storage.from(BUCKET).remove(createdKeys);
  if (otherProject) await service.from('projects').delete().eq('id', otherProject);
});

describe('project documentation bucket: direct storage access by an unrelated user', () => {
  it('refuses a direct download of another project’s object', async () => {
    const { data, error } = await clientB.storage.from(BUCKET).download(otherKey);
    expect(error).not.toBeNull();
    expect(data).toBeNull();
  });

  it('refuses a direct upload into another project’s folder', async () => {
    const key = `${otherProject}/${userB}/${randomUUID()}-doc.pdf`;
    const { data, error } = await clientB.storage
      .from(BUCKET)
      .upload(key, new Blob([SECRET], { type: 'application/pdf' }), {
        contentType: 'application/pdf',
      });
    if (data) createdKeys.push(key);
    expect(error).not.toBeNull();
    expect(await survives(key)).toBe(false);
  });

  it('removes nothing when asked to remove another project’s object directly', async () => {
    const { data, error } = await clientB.storage.from(BUCKET).remove([otherKey]);
    expect(error !== null || (data ?? []).length === 0).toBe(true);
    expect(await survives(otherKey)).toBe(true);
  });

  it('lists nothing for another project’s folder', async () => {
    const { data, error } = await clientB.storage.from(BUCKET).list(otherProject);
    expect(error).toBeNull();
    expect(data ?? []).toEqual([]);
  });

  it('lists nothing at the bucket root for another project', async () => {
    const { data, error } = await clientB.storage.from(BUCKET).list('');
    expect(error).toBeNull();
    expect((data ?? []).map((entry) => entry.name)).not.toContain(otherProject);
  });
});
