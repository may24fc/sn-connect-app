import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SampleRole, serviceClient, signInAs } from './local-supabase';

/**
 * Knowledge sources with access_level 'admin' are for the admin and super_admin
 * roles only. Other signed-in roles may read active 'all' sources and their
 * chunks, but no admin-level source, chunk, or stored file. The ai-knowledge
 * bucket is read through the service-role client only.
 */

const BUCKET = 'ai-knowledge';
const service = serviceClient();
const runId = randomUUID();
const adminFilePath = `knowledge-sources/txt/${runId}_rls-admin.txt`;
const adminFileName = adminFilePath.split('/').pop() ?? '';
const adminFileFolder = 'knowledge-sources/txt';
const embedding = `[${Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`;

let allSourceId = '';
let adminSourceId = '';

async function readableSourceIds(client: SupabaseClient): Promise<Array<string>> {
  const { data } = await client
    .from('knowledge_sources')
    .select('id')
    .in('id', [allSourceId, adminSourceId]);
  return ((data ?? []) as Array<{ id: string }>).map((row) => row.id).sort();
}

async function readableChunkSourceIds(client: SupabaseClient): Promise<Array<string>> {
  const { data } = await client
    .from('knowledge_embeddings')
    .select('source_id')
    .in('source_id', [allSourceId, adminSourceId]);
  return ((data ?? []) as Array<{ source_id: string }>).map((row) => row.source_id).sort();
}

describe('knowledge access_level (local stack)', () => {
  beforeAll(async () => {
    const upload = await service.storage
      .from(BUCKET)
      .upload(adminFilePath, new Blob(['admin-only-content'], { type: 'text/plain' }), {
        contentType: 'text/plain',
      });
    if (upload.error) throw upload.error;

    const sources = await service
      .from('knowledge_sources')
      .insert([
        {
          title: `rls all ${runId}`,
          source_type: 'manual',
          content: 'all-level content',
          access_level: 'all',
          processing_status: 'ready',
          is_active: true,
        },
        {
          title: `rls admin ${runId}`,
          source_type: 'txt',
          file_path: adminFilePath,
          access_level: 'admin',
          processing_status: 'ready',
          is_active: true,
        },
      ])
      .select('id, access_level');
    if (sources.error || !sources.data) throw sources.error ?? new Error('no sources inserted');
    for (const row of sources.data as Array<{ id: string; access_level: string }>) {
      if (row.access_level === 'admin') adminSourceId = row.id;
      else allSourceId = row.id;
    }

    const chunks = await service.from('knowledge_embeddings').insert([
      { source_id: allSourceId, chunk_index: 0, chunk_text: 'all-level chunk', embedding },
      { source_id: adminSourceId, chunk_index: 0, chunk_text: 'admin-level chunk', embedding },
    ]);
    if (chunks.error) throw chunks.error;
  });

  afterAll(async () => {
    const ids = [allSourceId, adminSourceId].filter(Boolean);
    if (ids.length > 0) {
      await service.from('knowledge_embeddings').delete().in('source_id', ids);
      await service.from('knowledge_sources').delete().in('id', ids);
    }
    await service.storage.from(BUCKET).remove([adminFilePath]);
  });

  it('shows an employee only the all-level source and its chunks', async () => {
    const { client } = await signInAs('employee');

    expect(await readableSourceIds(client)).toEqual([allSourceId]);
    expect(await readableChunkSourceIds(client)).toEqual([allSourceId]);
  });

  it('denies an employee the admin-level file in storage', async () => {
    const { client } = await signInAs('employee');

    const downloaded = await client.storage.from(BUCKET).download(adminFilePath);
    expect(downloaded.data).toBeNull();

    const signed = await client.storage.from(BUCKET).createSignedUrl(adminFilePath, 60);
    expect(signed.data).toBeNull();

    const listed = await client.storage
      .from(BUCKET)
      .list(adminFileFolder, { search: adminFileName });
    expect((listed.data ?? []).map((item) => item.name)).not.toContain(adminFileName);
  });

  it.each<SampleRole>(['admin', 'super_admin'])(
    'shows %s both sources and their chunks',
    async (role) => {
      const { client } = await signInAs(role);

      const expected = [allSourceId, adminSourceId].sort();
      expect(await readableSourceIds(client)).toEqual(expected);
      expect(await readableChunkSourceIds(client)).toEqual(expected);
    }
  );
});
