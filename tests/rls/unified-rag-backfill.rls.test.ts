import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EmbedGateClosedError } from '@hr-portal/ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyBackfill } from '../../apps/web/src/lib/ai/rag/bsb-backfill';
import { type EmbedBatchFn, indexBsbSource } from '../../apps/web/src/lib/ai/rag/bsb-index';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { localEnv, serviceClient } from './local-supabase';

/**
 * PR2 (§6): the meeting-note index backfill, end to end against the LOCAL stack only.
 *
 * - Every CLI run is restricted to this suite's fixtures with the local-only `--source-ids`
 *   (review round 1, S7), so nothing else in the local database is touched.
 * - The dry run (the real CLI, `pnpm ai:backfill-bsb-index -- --json`) writes nothing and prints
 *   counts and scope only, never a title or note text.
 * - The CLI ignores conflicting credentials inherited from the shell (S3).
 * - B1: a note edited before the first embedding request sends nothing; a note revoked between
 *   batches stops before the next batch. Both are superseded, nothing is published. The gate is
 *   the real one-statement snapshot check.
 * - `--apply --fake-embeddings` (deterministic vectors, no OpenAI call; refused for a remote
 *   database) indexes every eligible fixture: chunks verbatim at the current revision, with the
 *   ready mark published in the same transaction, and writes one counts-only audit row (S2).
 * - A re-run is a no-op: nothing selected from the fixtures, no state or chunk changes.
 * - A revoked note is never selected, and one revoked between plan and apply is skipped.
 *
 * Fixtures are fictional, inserted here and deleted in afterAll; nothing persists.
 */

const service = serviceClient();
const runId = randomUUID();
const ROOT = new URL('../../', import.meta.url);

type Key = 'long' | 'short' | 'revoked' | 'changing' | 'revokeMid' | 'revokeLater';
const ids = {} as Record<Key, string>;
const titles: Array<string> = [];
const MARKER = `fictionalmarker${runId.replace(/-/g, '').slice(0, 10)}`;

function longText(seed: string): string {
  return Array.from(
    { length: 40 },
    (_, i) =>
      `Paragraph ${i + 1} of the ${seed} note: the fictional team ${MARKER} reviewed the roster, agreed on the next step and recorded who follows up.`
  ).join('\n\n');
}

async function insertNote(key: Key, text: string, overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  const title = `Backfill fixture ${key} ${runId}`;
  titles.push(title);
  const { data, error } = await service
    .from('bsb_okf_sources')
    .insert({
      drive_file_id: `rls-backfill-${key}-${runId}`,
      title,
      source_modified_at: new Date(Date.now() - 3_600_000).toISOString(),
      source_owner_email: 'owner@example.test',
      classification: 'Imported Google Doc',
      retention_rule: 'never',
      processor: 'openai',
      acl_checked_at: now,
      decided_at: now,
      decision: 'approved',
      approval_origin: 'auto',
      import_source: 'auto',
      imported_by: null,
      reviewer_id: null,
      okf: parseOkfV02(text),
      ...overrides,
    })
    .select('id')
    .single();
  if (error || !data) throw error ?? new Error(`no ${key} note inserted`);
  ids[key] = (data as { id: string }).id;
}

async function noteRevision(id: string): Promise<number> {
  const { data, error } = await service
    .from('bsb_okf_sources')
    .select('content_revision')
    .eq('id', id)
    .single();
  if (error || !data) throw error ?? new Error('note missing');
  return Number((data as { content_revision: number }).content_revision);
}

async function stateOf(id: string) {
  const { data, error } = await service
    .from('bsb_note_index_state')
    .select('status,indexed_revision,chunk_count,attempt_count,ready_at,last_error_code')
    .eq('source_id', id)
    .maybeSingle();
  if (error) throw error;
  return data as {
    status: string;
    indexed_revision: number | null;
    chunk_count: number | null;
    attempt_count: number;
    ready_at: string | null;
    last_error_code: string | null;
  } | null;
}

async function chunksOf(id: string) {
  const { data, error } = await service
    .from('bsb_note_chunks')
    .select('id,source_revision,chunk_index,start_offset,end_offset,chunk_text')
    .eq('source_id', id)
    .order('chunk_index');
  if (error) throw error;
  return (data ?? []) as Array<{
    id: string;
    source_revision: number;
    chunk_index: number;
    start_offset: number;
    end_offset: number;
    chunk_text: string;
  }>;
}

interface CliOutput {
  scope: { target: string; mode: string; selection: string };
  plan: { eligible: number; missingOrStale: number; selected: number; estimatedChunks: number };
  report?: { outcomes: Record<string, number>; errors: Record<string, number>; chunks: number };
  audited?: boolean;
  auditRecordId?: string;
}

/** Record ids of the audit rows this suite's applies wrote (R2-S5: teardown deletes only these). */
const auditRecordIds: Array<string> = [];

/**
 * Runs the real CLI against the local stack, restricted to this suite's fixtures. `env` adds
 * variables to the inherited environment (to prove the CLI ignores them).
 */
function cli(
  args: Array<string>,
  env: Record<string, string> = {}
): { output: CliOutput; raw: string } {
  const scope = `--source-ids=${Object.values(ids).join(',')}`;
  const result = spawnSync(
    'pnpm',
    ['--silent', 'ai:backfill-bsb-index', '--', '--json', scope, ...args],
    { cwd: ROOT, encoding: 'utf8', shell: true, timeout: 120_000, env: { ...process.env, ...env } }
  );
  const raw = `${result.stdout}\n${result.stderr}`;
  if (result.status !== 0) {
    throw new Error(`backfill CLI exited ${result.status}: ${result.stderr.slice(0, 400)}`);
  }
  const line = result.stdout
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.trim().startsWith('{'));
  if (!line) throw new Error('backfill CLI printed no JSON');
  const output = JSON.parse(line) as CliOutput;
  if (output.auditRecordId) auditRecordIds.push(output.auditRecordId);
  return { output, raw };
}

/** Batches of one chunk, honoring the gate before each batch exactly like embedTexts. */
function gatedEmbed(
  beforeBatch: (index: number) => Promise<void>,
  sent: { count: number }
): EmbedBatchFn {
  return async (texts, { gate }) => {
    const embeddings: Array<Array<number>> = [];
    for (let i = 0; i < texts.length; i++) {
      await beforeBatch(i);
      if (gate && !(await gate())) throw new EmbedGateClosedError();
      sent.count += 1;
      embeddings.push(Array.from({ length: 1536 }, (_, j) => (j === i % 1536 ? 1 : 0)));
    }
    return { embeddings, totalTokens: 0 };
  };
}

const unitEmbed = gatedEmbed(async () => undefined, { count: 0 });

beforeAll(async () => {
  // Safety: this suite writes, so it must be the local stack (the loader refuses remote URLs).
  expect(new URL(localEnv.url).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
  await insertNote('long', longText('long'));
  await insertNote(
    'short',
    `A short fictional note ${MARKER}: the team agreed to meet again next week.`
  );
  await insertNote('revoked', longText('revoked'), {
    decision: 'revoked',
    revoked_at: new Date().toISOString(),
  });
  await insertNote('changing', longText('changing'));
  await insertNote('revokeMid', longText('revoke-mid'));
  await insertNote('revokeLater', longText('revoke-later'));
}, 60_000);

afterAll(async () => {
  const noteIds = Object.values(ids);
  if (noteIds.length > 0) {
    await service.from('audit_logs').delete().in('record_id', noteIds);
    await service.from('bsb_okf_sources').delete().in('id', noteIds);
  }
  // The applies' own audit rows, by the record ids they reported: never another run's rows.
  if (auditRecordIds.length > 0) {
    await service
      .from('audit_logs')
      .delete()
      .eq('action', 'bsb_index_backfill')
      .in('record_id', auditRecordIds);
  }
}, 60_000);

describe('meeting-note index backfill (local stack)', () => {
  it('dry run: selects exactly the eligible fixtures, writes nothing, prints no titles or text', () => {
    const { output, raw } = cli([]);
    expect(output.scope).toMatchObject({ target: 'local', mode: 'dry-run' });
    expect(output.plan).toMatchObject({ eligible: 5, missingOrStale: 5, selected: 5 });
    expect(output.plan.estimatedChunks).toBeGreaterThanOrEqual(5);
    for (const title of titles) expect(raw).not.toContain(title);
    expect(raw).not.toContain(MARKER);
    expect(output.report).toBeUndefined();
  }, 150_000);

  it('S3: ignores conflicting credentials inherited from the shell', () => {
    const { output } = cli([], {
      NEXT_PUBLIC_SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'inherited-key-placeholder', // credential-check-allow: fictional
    });
    expect(output.scope).toMatchObject({ target: 'local', mode: 'dry-run' });
    expect(output.plan.selected).toBe(5);
  }, 150_000);

  it('the dry runs wrote no index state or chunks', async () => {
    for (const id of Object.values(ids)) {
      expect(await stateOf(id)).toBeNull();
      expect(await chunksOf(id)).toHaveLength(0);
    }
  });

  it('B1: a note edited before the first embedding request sends nothing', async () => {
    const before = await noteRevision(ids.changing);
    const sent = { count: 0 };
    const embed = gatedEmbed(async (i) => {
      if (i !== 0) return;
      const { error } = await service
        .from('bsb_okf_sources')
        .update({ okf: parseOkfV02(longText('changing, second version')) })
        .eq('id', ids.changing);
      if (error) throw error;
    }, sent);
    const report = await applyBackfill({ admin: service, embed }, [ids.changing]);
    expect(report).toMatchObject({ outcomes: { superseded: 1 }, errors: {}, chunks: 0 });
    expect(sent.count).toBe(0);
    expect(await noteRevision(ids.changing)).toBeGreaterThan(before);
    expect(await chunksOf(ids.changing)).toHaveLength(0);
    expect((await stateOf(ids.changing))?.status).not.toBe('ready');
  });

  it('B1: a note revoked between batches stops before the next batch; nothing is published', async () => {
    const sent = { count: 0 };
    const embed = gatedEmbed(async (i) => {
      if (i !== 1) return;
      const { error } = await service
        .from('bsb_okf_sources')
        .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
        .eq('id', ids.revokeMid);
      if (error) throw error;
    }, sent);
    const report = await applyBackfill({ admin: service, embed }, [ids.revokeMid]);
    expect(report).toMatchObject({ outcomes: { superseded: 1 }, errors: {}, chunks: 0 });
    expect(sent.count).toBe(1);
    expect(await chunksOf(ids.revokeMid)).toHaveLength(0);
    expect((await stateOf(ids.revokeMid))?.status).not.toBe('ready');
  });

  it('apply: indexes every eligible fixture verbatim at its current revision, audited; revoked notes skipped', async () => {
    const { output, raw } = cli(['--apply', '--fake-embeddings']);
    expect(output.scope).toMatchObject({ target: 'local', mode: 'apply' });
    expect(output.report?.errors).toEqual({});
    expect(output.report?.outcomes).toEqual({ indexed: 4 });
    expect(output.audited).toBe(true);
    for (const title of titles) expect(raw).not.toContain(title);
    expect(raw).not.toContain(MARKER);

    for (const key of ['long', 'short', 'changing', 'revokeLater'] as const) {
      const id = ids[key];
      const revision = await noteRevision(id);
      const state = await stateOf(id);
      const chunks = await chunksOf(id);
      expect(state).toMatchObject({
        status: 'ready',
        indexed_revision: revision,
        last_error_code: null,
      });
      expect(chunks.length).toBe(state?.chunk_count);
      expect(chunks.every((c) => c.source_revision === revision)).toBe(true);
      const { data } = await service.from('bsb_okf_sources').select('okf').eq('id', id).single();
      const sourceText = (data as { okf: { sourceText: string } }).okf.sourceText;
      for (const chunk of chunks) {
        expect(sourceText.slice(chunk.start_offset, chunk.end_offset)).toBe(chunk.chunk_text);
      }
    }
    expect((await chunksOf(ids.long)).length).toBeGreaterThan(1);
    for (const key of ['revoked', 'revokeMid'] as const) {
      expect((await stateOf(ids[key]))?.status ?? null).not.toBe('ready');
      expect(await chunksOf(ids[key])).toHaveLength(0);
    }

    expect(output.auditRecordId).toMatch(/^[0-9a-f-]{36}$/);
    const { data: audit } = await service
      .from('audit_logs')
      .select('action,table_name,metadata')
      .eq('action', 'bsb_index_backfill')
      .eq('record_id', output.auditRecordId ?? '');
    expect(audit).toHaveLength(1);
    const metadata = (audit?.[0] as { metadata: Record<string, unknown> }).metadata;
    expect(metadata).toMatchObject({ selected: 4, outcomes: { indexed: 4 } });
    expect(JSON.stringify(metadata)).not.toContain(MARKER);
  }, 150_000);

  it('re-run is a no-op: no fixture selected, state and chunks unchanged', async () => {
    const keys = ['long', 'short', 'changing', 'revokeLater'] as const;
    const snapshot = () =>
      Promise.all(
        keys.map(async (k) => ({ state: await stateOf(ids[k]), chunks: await chunksOf(ids[k]) }))
      );
    const before = await snapshot();

    const { output } = cli(['--apply', '--fake-embeddings']);
    expect(output.plan).toMatchObject({ eligible: 4, missingOrStale: 0, selected: 0 });
    expect(output.report?.outcomes).toEqual({});
    expect(await snapshot()).toEqual(before);

    const result = await indexBsbSource({ admin: service, embed: unitEmbed }, ids.long);
    expect(result.outcome).toBe('already_ready');
  }, 150_000);

  it('a note revoked between plan and apply is skipped, and its index is erased', async () => {
    const { error } = await service
      .from('bsb_okf_sources')
      .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
      .eq('id', ids.revokeLater);
    expect(error).toBeNull();

    const report = await applyBackfill({ admin: service, embed: unitEmbed }, [ids.revokeLater]);
    expect(report).toMatchObject({ outcomes: { ineligible: 1 }, errors: {}, chunks: 0 });
    expect(await chunksOf(ids.revokeLater)).toHaveLength(0);
    expect((await stateOf(ids.revokeLater))?.status).not.toBe('ready');
  });
});
