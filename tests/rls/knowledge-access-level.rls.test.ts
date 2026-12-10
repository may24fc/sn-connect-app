import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SampleRole, serviceClient, signInAs } from './local-supabase';

/**
 * Knowledge sources with access_level 'admin' are for the admin and super_admin
 * roles only. Other signed-in roles may read active, non-deleted 'all' sources
 * and their chunks, and nothing else. The ai-knowledge bucket is read through
 * the service-role client only, for every role.
 */

const BUCKET = 'ai-knowledge';
const service = serviceClient();
const runId = randomUUID();
const adminFilePath = `knowledge-sources/txt/${runId}_rls-admin.txt`;
const adminFileName = adminFilePath.split('/').pop() ?? '';
const adminFileFolder = 'knowledge-sources/txt';
const embedding = `[${Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`;

type FixtureKey = 'all' | 'admin' | 'inactive' | 'deleted' | 'nullLevel';

const fixtures: Record<FixtureKey, Record<string, unknown>> = {
  all: { source_type: 'manual', content: 'all-level content', access_level: 'all' },
  admin: { source_type: 'txt', file_path: adminFilePath, access_level: 'admin' },
  inactive: {
    source_type: 'manual',
    content: 'inactive content',
    access_level: 'all',
    is_active: false,
  },
  deleted: {
    source_type: 'manual',
    content: 'deleted content',
    access_level: 'all',
    deleted_at: new Date().toISOString(),
  },
  nullLevel: { source_type: 'manual', content: 'unset-level content', access_level: null },
};

const ids = {} as Record<FixtureKey, string>;

function allIds(): Array<string> {
  return Object.values(ids);
}

function idsOf(...keys: Array<FixtureKey>): Array<string> {
  return keys.map((key) => ids[key]).sort();
}

async function readableSourceIds(client: SupabaseClient): Promise<Array<string>> {
  const { data } = await client.from('knowledge_sources').select('id').in('id', allIds());
  return ((data ?? []) as Array<{ id: string }>).map((row) => row.id).sort();
}

async function readableChunkSourceIds(client: SupabaseClient): Promise<Array<string>> {
  const { data } = await client
    .from('knowledge_embeddings')
    .select('source_id')
    .in('source_id', allIds());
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

    for (const [key, fields] of Object.entries(fixtures) as Array<
      [FixtureKey, Record<string, unknown>]
    >) {
      const { data, error } = await service
        .from('knowledge_sources')
        .insert({
          title: `rls ${key} ${runId}`,
          processing_status: 'ready',
          is_active: true,
          ...fields,
        })
        .select('id')
        .single();
      if (error || !data) throw error ?? new Error(`no ${key} source inserted`);
      ids[key] = (data as { id: string }).id;
    }

    const chunks = await service.from('knowledge_embeddings').insert(
      allIds().map((sourceId) => ({
        source_id: sourceId,
        chunk_index: 0,
        chunk_text: 'fixture chunk',
        embedding,
      }))
    );
    if (chunks.error) throw chunks.error;
  });

  afterAll(async () => {
    const created = allIds();
    if (created.length > 0) {
      await service.from('knowledge_embeddings').delete().in('source_id', created);
      await service.from('knowledge_sources').delete().in('id', created);
    }
    await service.storage.from(BUCKET).remove([adminFilePath]);
  });

  it('shows an employee only the active all-level source and its chunks', async () => {
    const { client } = await signInAs('employee');

    // Excludes admin-level, inactive, soft-deleted and unset access_level sources.
    expect(await readableSourceIds(client)).toEqual(idsOf('all'));
    expect(await readableChunkSourceIds(client)).toEqual(idsOf('all'));
  });

  it.each<SampleRole>(['admin', 'super_admin'])(
    'shows %s every source and its chunks',
    async (role) => {
      const { client } = await signInAs(role);

      const expected = idsOf('all', 'admin', 'inactive', 'deleted', 'nullLevel');
      expect(await readableSourceIds(client)).toEqual(expected);
      expect(await readableChunkSourceIds(client)).toEqual(expected);
    }
  );

  it.each<SampleRole>(['employee', 'admin', 'super_admin'])(
    'denies %s direct reads of the knowledge file in storage',
    async (role) => {
      const { client } = await signInAs(role);

      const downloaded = await client.storage.from(BUCKET).download(adminFilePath);
      expect(downloaded.data).toBeNull();

      const signed = await client.storage.from(BUCKET).createSignedUrl(adminFilePath, 60);
      expect(signed.data).toBeNull();

      const listed = await client.storage
        .from(BUCKET)
        .list(adminFileFolder, { search: adminFileName });
      expect((listed.data ?? []).map((item) => item.name)).not.toContain(adminFileName);
    }
  );
});
