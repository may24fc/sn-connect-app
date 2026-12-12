import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type EmbedBatchFn, indexBsbSource } from '../../apps/web/src/lib/ai/rag/bsb-index';
import { SWEEP_LIMIT, runErasure } from '../../apps/web/src/lib/ai/rag/bsb-reconcile';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { localEnv, serviceClient, signInAs } from './local-supabase';
import { SqlSession } from './sql-session';

/**
 * PR2 review round 2 (20261211000007), against the LOCAL stack only:
 *
 * - R2-B1: every function that casts to `vector` resolves it in `public` or `extensions`, the
 *   two layouts PR1 supports (pinned search_path includes `extensions`).
 * - R2-B2: attempt bookkeeping and a revocation take their locks in the same order (source,
 *   then state). A late attempt recording on a ready note, racing a revocation, both commit:
 *   no deadlock aborts the revocation.
 * - R2-S1: sweep v3 moves past recently expired notes that are already clean, so 250 of them
 *   still end in `drained`; a note skipped for a lock holds the cursor back.
 * - R2-S2: purge v2 lets one runner at a time purge; a second runner gets busy, never drained.
 * - R2-N1: effective EXECUTE on every function added in 000006 and 000007: anon and
 *   authenticated denied, service_role granted.
 *
 * Fixtures are fictional, inserted here and deleted in afterAll.
 */

const service = serviceClient();
const runId = randomUUID();
const prefix = `rls-round2-${runId}`;
const threadIds: Array<string> = [];

const unitVector = (axis: number) => Array.from({ length: 1536 }, (_, i) => (i === axis ? 1 : 0));
const unitEmbed: EmbedBatchFn = async (texts, { gate }) => {
  if (gate && !(await gate())) throw new Error('gate closed');
  return { embeddings: texts.map((_, i) => unitVector(i % 1536)), totalTokens: 0 };
};

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const at = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();

function noteFields(key: string, overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  const body = Array.from(
    { length: 12 },
    (_, i) => `Paragraph ${i + 1} of the ${key} fixture: the fictional team agreed on a next step.`
  ).join('\n\n');
  return {
    drive_file_id: `${prefix}-${key}`,
    title: `Round 2 fixture ${key} ${runId}`,
    source_modified_at: at(-60),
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
    okf: parseOkfV02(body),
    ...overrides,
  };
}

async function insertNotes(rows: Array<Record<string, unknown>>): Promise<Array<string>> {
  const out: Array<string> = [];
  for (let i = 0; i < rows.length; i += 100) {
    const { data, error } = await service
      .from('bsb_okf_sources')
      .insert(rows.slice(i, i + 100))
      .select('id');
    if (error || !data) throw error ?? new Error('no notes inserted');
    out.push(...(data as Array<{ id: string }>).map((row) => row.id));
  }
  return out;
}

async function state(id: string) {
  const { data } = await service
    .from('bsb_note_index_state')
    .select('status,attempt_count')
    .eq('source_id', id)
    .maybeSingle();
  return data as { status: string; attempt_count: number } | null;
}

async function chunkCount(id: string) {
  const { count, error } = await service
    .from('bsb_note_chunks')
    .select('id', { count: 'exact', head: true })
    .eq('source_id', id);
  if (error) throw error;
  return count ?? 0;
}

type SweepRow = {
  sources_swept: number;
  sources_skipped: number;
  drained: boolean;
  busy: boolean;
  next_after: string | null;
};

async function sweepV3(pLimit: number, pAfter: string | null): Promise<SweepRow> {
  const { data, error } = await service.rpc('sweep_ineligible_bsb_content_v3', {
    p_limit: pLimit,
    p_after: pAfter,
  });
  expect(error).toBeNull();
  return (data as Array<SweepRow>)[0] as SweepRow;
}

/** Polls until a backend whose query matches `pattern` waits on a lock (any blocker). */
async function waitForLockWait(session: SqlSession, pattern: string, pending: Promise<unknown>) {
  let settled = false;
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  const deadline = Date.now() + 7_000;
  while (Date.now() < deadline) {
    const { out } = await session.run(
      `SELECT pg_stat_clear_snapshot(); SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query ILIKE ${sqlString(pattern)};`
    );
    if (Number(out.split('\n').pop()) > 0) return;
    if (settled) throw new Error(`the request matching ${pattern} settled before it waited`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no backend matching ${pattern} waited on a lock`);
}

beforeAll(() => {
  expect(new URL(localEnv.url).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
});

afterAll(async () => {
  if (threadIds.length > 0) await service.from('unified_ai_threads').delete().in('id', threadIds);
  const { data } = await service
    .from('bsb_okf_sources')
    .select('id')
    .like('drive_file_id', `${prefix}-%`);
  const all = ((data ?? []) as Array<{ id: string }>).map((row) => row.id);
  for (let i = 0; i < all.length; i += 200) {
    await service
      .from('audit_logs')
      .delete()
      .in('record_id', all.slice(i, i + 200));
  }
  await service.from('bsb_okf_sources').delete().like('drive_file_id', `${prefix}-%`);
}, 120_000);

describe('pgvector schema (R2-B1)', () => {
  it('every feature function that uses vector can resolve it in public or extensions', async () => {
    const session = SqlSession.open();
    try {
      const { out } = await session.run(
        `SELECT p.proname || '|' || coalesce(array_to_string(p.proconfig, ';'), '-')
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND (p.proname LIKE 'bsb\\_%' OR p.proname LIKE '%unified%')
            AND (
              p.prosrc ~* '(::|\\m)vector\\M' OR p.prosrc ~ '<=>'
              OR EXISTS (
                SELECT 1 FROM pg_type t
                 WHERE t.typname = 'vector'
                   AND (t.oid = ANY (p.proargtypes::oid[]) OR t.oid = p.prorettype)
              )
            )
          ORDER BY 1;`
      );
      const rows = out
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [name, config] = line.split('|');
          return { name, config: config ?? '' };
        });
      const names = rows.map((row) => row.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'bsb_note_index_stage',
          'match_unified_chunks',
          // PR4 round 2: takes a vector argument; must resolve it through `extensions` too.
          'match_unified_chunks_v2',
          'unified_rag_match_chunks_core',
        ])
      );
      for (const row of rows) {
        const path = row.config.match(/search_path=([^;]*)/)?.[1] ?? '';
        expect({ name: row.name, hasExtensions: /\bextensions\b/.test(path) }).toEqual({
          name: row.name,
          hasExtensions: true,
        });
      }
    } finally {
      await session.close();
    }
  });
});

describe('lock order: attempt bookkeeping vs revocation (R2-B2)', () => {
  it('a late attempt recording on a ready note and a concurrent revocation both commit', async () => {
    const [id] = await insertNotes([noteFields('deadlock')]);
    if (!id) throw new Error('no fixture');
    const indexed = await indexBsbSource({ admin: service, embed: unitEmbed }, id);
    expect(indexed.outcome).toBe('indexed');
    expect((await state(id))?.status).toBe('ready');

    const session = SqlSession.open();
    try {
      // Hold the state row so both requests line up behind it, as a slow worker would.
      await session.run(
        `BEGIN; SELECT 1 FROM public.bsb_note_index_state WHERE source_id = ${sqlString(id)} FOR UPDATE;`
      );
      const attempt = Promise.resolve(
        service.rpc('bsb_note_index_record_attempt', {
          p_source_id: id,
          p_status: 'failed',
          p_error_code: 'embed_failed',
          p_count_attempt: false,
        })
      );
      await session.waitForLockWaiter('bsb_note_index_record_attempt', attempt);
      const revoke = Promise.resolve(
        service
          .from('bsb_okf_sources')
          .update({ decision: 'revoked', revoked_at: new Date().toISOString() })
          .eq('id', id)
      );
      await waitForLockWait(session, '%bsb_okf_sources%', revoke);
      await session.run('ROLLBACK;');

      const [attempted, revoked] = await Promise.all([attempt, revoke]);
      expect(attempted.error?.code ?? null).toBeNull();
      expect(revoked.error?.code ?? null).toBeNull();
    } finally {
      await session.close();
    }
    expect((await state(id))?.status).toBe('stale');
    expect(await chunkCount(id)).toBe(0);
  }, 60_000);
});

describe('sweep v3 cursor (R2-S1)', () => {
  const COUNT = 250;
  let clean: Array<string> = [];

  beforeAll(async () => {
    // Expired an hour ago, never indexed, no answers: already clean, but inside the one-day
    // window in which the sweep still checks them for an in-flight answer write.
    clean = await insertNotes(
      Array.from({ length: COUNT }, (_, i) => noteFields(`clean-${i}`, { expires_at: at(-60) }))
    );
    clean.sort();
  }, 60_000);

  it('the round-1 sweep never drains with 200+ clean expired notes (the defect)', async () => {
    const { data, error } = await service.rpc('sweep_ineligible_bsb_content_v2', {
      p_limit: SWEEP_LIMIT,
    });
    expect(error).toBeNull();
    expect((data as Array<SweepRow>)[0]?.drained).toBe(false);
  });

  it(`${COUNT} recently expired, already-clean notes end in drained`, async () => {
    const report = await runErasure({ admin: service, deadline: Date.now() + 50_000 });
    expect(report.failed).toEqual([]);
    expect(report.sweepIncomplete).toBe(false);
    expect(report.sweepRuns.at(-1)?.drained).toBe(true);
    expect(report.sweepRuns.length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('a clean note skipped for a lock holds the cursor back until it is checked', async () => {
    const locked = clean[10] as string;
    const session = SqlSession.open();
    let held: SweepRow;
    try {
      await session.run(
        `BEGIN; SELECT 1 FROM public.bsb_okf_sources WHERE id = ${sqlString(locked)} FOR SHARE;`
      );
      held = await sweepV3(1000, null);
      await session.run('ROLLBACK;');
    } finally {
      await session.close();
    }
    expect(held.sources_skipped).toBeGreaterThanOrEqual(1);
    expect(held.drained).toBe(false);
    expect(held.next_after === null || held.next_after < locked).toBe(true);

    const next = await sweepV3(1000, held.next_after);
    expect(next).toMatchObject({ sources_skipped: 0, drained: true, busy: false });
  }, 60_000);

  it('a second concurrent sweep is busy, not drained', async () => {
    const session = SqlSession.open();
    try {
      await session.run(
        "BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('bsb_erasure_sweep', 0));"
      );
      const busy = await sweepV3(200, null);
      expect(busy).toMatchObject({ sources_swept: 0, drained: false, busy: true });
      await session.run('ROLLBACK;');
    } finally {
      await session.close();
    }
  }, 60_000);
});

describe('one purge runner at a time (R2-S2)', () => {
  const turns: Array<string> = [];

  beforeAll(async () => {
    const admin = await signInAs('admin');
    for (let i = 0; i < 3; i++) {
      const { data: thread, error } = await service
        .from('unified_ai_threads')
        .insert({ user_id: admin.userId, title: 'RLS round 2 purge fixture' })
        .select('id')
        .single();
      if (error || !thread) throw error ?? new Error('no thread');
      const threadId = (thread as { id: string }).id;
      threadIds.push(threadId);
      const { data: turn, error: turnError } = await admin.client
        .from('unified_ai_turns')
        .insert({
          thread_id: threadId,
          user_id: admin.userId,
          question: 'Summarize the fixture note.',
          context_used: 'bsb',
        })
        .select('id')
        .single();
      if (turnError || !turn) throw turnError ?? new Error('no turn');
      const turnId = (turn as { id: string }).id;
      turns.push(turnId);
      const { error: persistError } = await service.rpc('persist_unified_turn_answer', {
        p_turn_id: turnId,
        p_intent: 'summarize',
        p_status: 'complete',
        p_answer: 'A fictional generated summary.',
        p_citations: [],
        p_model: 'fixture-model',
        p_prompt_tokens: 10,
        p_completion_tokens: 5,
        p_bsb_refs: [],
      });
      if (persistError) throw persistError;
    }
    await service
      .from('unified_ai_threads')
      .update({ deleted_at: at(-8 * 24 * 60) })
      .in('id', threadIds);
  }, 60_000);

  it('a runner that finds another purging gets busy (not drained); the holder then drains', async () => {
    const session = SqlSession.open();
    try {
      // Runner one: holds the purge lock in an open transaction after one batch of one.
      const { out } = await session.run(
        "BEGIN; SELECT purged || '|' || drained || '|' || busy FROM public.purge_deleted_thread_answers_v2(1);"
      );
      expect(out.split('\n').pop()).toBe('1|false|false');

      // Runner two: purges nothing and must not call that drained.
      const second = await service.rpc('purge_deleted_thread_answers_v2', { p_limit: 1 });
      expect(second.error).toBeNull();
      expect((second.data as Array<Record<string, unknown>>)[0]).toEqual({
        purged: 0,
        drained: false,
        busy: true,
      });

      // The erasure job as runner two: the purge is reported incomplete.
      const report = await runErasure({ admin: service, deadline: Date.now() + 50_000 });
      expect(report.purgeIncomplete).toBe(true);
      expect(report.failed).toEqual([]);

      await session.run('COMMIT;');
    } finally {
      await session.close();
    }

    let drained = false;
    for (let i = 0; i < 20 && !drained; i++) {
      const { data, error } = await service.rpc('purge_deleted_thread_answers_v2', {
        p_limit: 1,
      });
      expect(error).toBeNull();
      const row = (data as Array<{ drained: boolean; busy: boolean }>)[0];
      expect(row?.busy).toBe(false);
      drained = row?.drained === true;
    }
    expect(drained).toBe(true);
    const { data: answers } = await service.rpc('read_unified_turn_answers', {
      p_turn_ids: turns,
    });
    const rows = (answers ?? []) as Array<{ redaction_reason: string | null }>;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.redaction_reason === 'thread_retention')).toBe(true);
  }, 120_000);
});

describe('effective EXECUTE on the round-1 and round-2 functions (R2-N1)', () => {
  const functions = [
    'bsb_note_index_publish(uuid, bigint, timestamptz, jsonb)',
    'bsb_note_index_record_attempt(uuid, text, text, boolean)',
    'sweep_ineligible_bsb_content_v2(integer)',
    'bsb_index_candidates(integer, uuid[])',
    'sweep_ineligible_bsb_content_v3(integer, uuid)',
    'purge_deleted_thread_answers_v2(integer)',
  ];

  it('anon and authenticated are denied; service_role is granted', async () => {
    const session = SqlSession.open();
    try {
      const rows: Array<string> = [];
      for (const fn of functions) {
        const signature = sqlString(`public.${fn}`);
        const { out } = await session.run(
          `SELECT has_function_privilege('anon', ${signature}, 'EXECUTE') || '|' || has_function_privilege('authenticated', ${signature}, 'EXECUTE') || '|' || has_function_privilege('service_role', ${signature}, 'EXECUTE');`
        );
        rows.push(`${fn} ${out.trim()}`);
      }
      expect(rows).toEqual(functions.map((fn) => `${fn} false|false|true`));
    } finally {
      await session.close();
    }
  });
});
