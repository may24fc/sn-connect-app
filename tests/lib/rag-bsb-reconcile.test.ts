import {
  PURGE_LIMIT,
  PURGE_MAX_RUNS,
  RECONCILE_MAX_PER_RUN,
  SWEEP_LIMIT,
  SWEEP_MAX_RUNS,
  findStaleNotes,
  runReconcile,
} from '@/lib/ai/rag/bsb-reconcile';
// @vitest-environment node
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

/**
 * PR2 (D3): the daily reconcile. The sweep repeats until a run handles fewer notes than its
 * limit, the purge likewise, then stale notes are re-enqueued oldest attempt first, at most 200.
 * Every database call must carry an abort signal.
 */

const NOW = () => new Date('2026-12-11T00:00:00Z');

function noteRow(
  i: number,
  state: Record<string, unknown> | null,
  overrides: Record<string, unknown> = {}
) {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    content_revision: 2,
    tenant_key: 'sn-group',
    decision: 'approved',
    revoked_at: null,
    expires_at: null,
    retention_rule: 'never',
    retention_until: null,
    classification: 'internal',
    processor: 'openai',
    source_owner_email: 'owner@example.test',
    acl_checked_at: '2026-01-01T00:00:00+00:00',
    bsb_note_index_state: state,
    ...overrides,
  };
}

type Reply = { data?: unknown; error?: { message: string } | null };

interface Scripted {
  sweeps?: Array<Reply>;
  purges?: Array<Reply>;
  notes?: Reply;
}

function fakeAdmin(script: Scripted) {
  const calls: Array<{ name: string; bounded: boolean; payload?: unknown }> = [];
  const sweeps = [...(script.sweeps ?? [])];
  const purges = [...(script.purges ?? [])];
  const settle = (reply: Reply | undefined) => ({
    data: reply?.data ?? null,
    error: reply?.error ?? null,
  });

  const pending = (name: string, payload: unknown, reply: () => Reply | undefined) => {
    const call = { name, bounded: false, payload };
    calls.push(call);
    const chain = {
      select: () => chain,
      eq: () => chain,
      is: () => chain,
      order: () => chain,
      limit: () => chain,
      abortSignal: (signal: AbortSignal) => {
        call.bounded = signal instanceof AbortSignal;
        return Promise.resolve(settle(reply()));
      },
    };
    return chain;
  };
  const client = {
    rpc: (name: string, payload: unknown) =>
      pending(name, payload, () =>
        name === 'sweep_ineligible_bsb_content' ? sweeps.shift() : purges.shift()
      ),
    from: (table: string) => pending(`from:${table}`, undefined, () => script.notes),
  };
  return { admin: client as unknown as SupabaseClient, calls };
}

const sweepRow = (swept: number, skipped = 0) => ({
  data: [
    {
      sources_swept: swept,
      sources_skipped: skipped,
      chunks_deleted: swept * 3,
      answers_purged: 1,
    },
  ],
});

function deps(
  script: Scripted,
  overrides: { send?: ReturnType<typeof vi.fn>; deadline?: number } = {}
) {
  const fake = fakeAdmin(script);
  const log = vi.fn();
  const send = overrides.send ?? vi.fn(async () => ({ ids: [] }));
  return {
    fake,
    log,
    send,
    run: () =>
      runReconcile({
        admin: fake.admin,
        send,
        now: NOW,
        deadline: overrides.deadline ?? Date.now() + 50_000,
        log,
      }),
  };
}

describe('runReconcile: sweep and purge loops', () => {
  it('repeats the sweep while a run is full (swept + skipped), then stops on a short run', async () => {
    const { fake, log, run } = deps({
      sweeps: [sweepRow(150, 50), sweepRow(SWEEP_LIMIT), sweepRow(3, 1)],
      purges: [{ data: 0 }],
      notes: { data: [] },
    });
    const report = await run();
    expect(report.sweepRuns).toHaveLength(3);
    expect(report.sweepIncomplete).toBe(false);
    expect(
      fake.calls.filter((c) => c.name === 'sweep_ineligible_bsb_content').map((c) => c.payload)
    ).toEqual(Array.from({ length: 3 }, () => ({ p_limit: SWEEP_LIMIT })));
    // Each run is logged with its counts, sources_skipped included; never ids or text.
    const sweepLogs = log.mock.calls.filter(([message]) => message === 'bsb index sweep run');
    expect(sweepLogs.map(([, counts]) => counts)).toEqual([
      { run: 1, sources_swept: 150, sources_skipped: 50, chunks_deleted: 450, answers_purged: 1 },
      { run: 2, sources_swept: 200, sources_skipped: 0, chunks_deleted: 600, answers_purged: 1 },
      { run: 3, sources_swept: 3, sources_skipped: 1, chunks_deleted: 9, answers_purged: 1 },
    ]);
  });

  it('caps the sweep at SWEEP_MAX_RUNS and flags it incomplete', async () => {
    const { report } = await (async () => {
      const d = deps({
        sweeps: Array.from({ length: SWEEP_MAX_RUNS + 2 }, () => sweepRow(SWEEP_LIMIT)),
        purges: [{ data: 0 }],
        notes: { data: [] },
      });
      return { report: await d.run() };
    })();
    expect(report.sweepRuns).toHaveLength(SWEEP_MAX_RUNS);
    expect(report.sweepIncomplete).toBe(true);
  });

  it('stops the sweep when too little time is left, and flags it incomplete', async () => {
    const { run, fake } = deps(
      { sweeps: [sweepRow(1)], notes: { data: [] } },
      { deadline: Date.now() + 1_000 }
    );
    const report = await run();
    expect(report.sweepIncomplete).toBe(true);
    expect(report.purgeIncomplete).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });

  it('records a failed sweep and still runs the purge and the re-enqueue', async () => {
    const { run } = deps({
      sweeps: [{ error: { message: 'lock timeout' } }],
      purges: [{ data: 2 }],
      notes: { data: [noteRow(1, null)] },
    });
    const report = await run();
    expect(report.failed).toEqual(['sweep']);
    expect(report.purgeRuns).toEqual([2]);
    expect(report.enqueued).toBe(1);
  });

  it('repeats the purge while a run is full, up to PURGE_MAX_RUNS', async () => {
    const { run } = deps({
      sweeps: [sweepRow(0)],
      purges: Array.from({ length: PURGE_MAX_RUNS + 1 }, () => ({ data: PURGE_LIMIT })),
      notes: { data: [] },
    });
    const report = await run();
    expect(report.purgeRuns).toHaveLength(PURGE_MAX_RUNS);
    expect(report.purgeIncomplete).toBe(true);
  });

  it('bounds every database call with an abort signal', async () => {
    const { run, fake } = deps({
      sweeps: [sweepRow(SWEEP_LIMIT), sweepRow(0)],
      purges: [{ data: 0 }],
      notes: { data: [noteRow(1, null)] },
    });
    await run();
    expect(fake.calls.length).toBeGreaterThan(3);
    expect(fake.calls.every((call) => call.bounded)).toBe(true);
  });
});

describe('runReconcile: re-enqueue', () => {
  it('sends missing or stale notes only, oldest attempt first (never attempted first)', async () => {
    const rows = [
      noteRow(1, { status: 'ready', indexed_revision: 2, last_attempt_at: '2026-12-01T00:00:00Z' }),
      noteRow(2, { status: 'ready', indexed_revision: 1, last_attempt_at: '2026-12-05T00:00:00Z' }),
      noteRow(3, {
        status: 'failed',
        indexed_revision: null,
        last_attempt_at: '2026-12-02T00:00:00Z',
      }),
      noteRow(4, null),
      noteRow(5, null, { processor: 'other' }),
      noteRow(6, null, { expires_at: '2026-01-01T00:00:00Z' }),
    ];
    const { run, send } = deps({
      sweeps: [sweepRow(0)],
      purges: [{ data: 0 }],
      notes: { data: rows },
    });
    const report = await run();
    expect(report.candidates).toBe(3);
    expect(report.enqueued).toBe(3);
    const events = send.mock.calls[0]?.[0] as Array<{
      name: string;
      data: { sourceId: string; reason: string };
    }>;
    expect(events.map((event) => event.data.sourceId)).toEqual([
      rows[3]?.id,
      rows[2]?.id,
      rows[1]?.id,
    ]);
    expect(events.every((event) => event.name === 'bsb/source.index.requested')).toBe(true);
    expect(events.every((event) => event.data.reason === 'reconcile')).toBe(true);
  });

  it(`enqueues at most ${RECONCILE_MAX_PER_RUN} per run, in batches`, async () => {
    const rows = Array.from({ length: RECONCILE_MAX_PER_RUN + 50 }, (_, i) => noteRow(i + 1, null));
    const { run, send } = deps({
      sweeps: [sweepRow(0)],
      purges: [{ data: 0 }],
      notes: { data: rows },
    });
    const report = await run();
    expect(report.candidates).toBe(RECONCILE_MAX_PER_RUN + 50);
    expect(report.enqueued).toBe(RECONCILE_MAX_PER_RUN);
    expect(send.mock.calls.map((call) => (call[0] as Array<unknown>).length)).toEqual([100, 100]);
  });

  it('stops enqueueing after a failed send and reports it', async () => {
    const send = vi.fn(async () => {
      throw new Error('inngest down');
    });
    const rows = [noteRow(1, null)];
    const { run } = deps(
      { sweeps: [sweepRow(0)], purges: [{ data: 0 }], notes: { data: rows } },
      { send }
    );
    const report = await run();
    expect(report.enqueued).toBe(0);
    expect(report.failed).toEqual(['enqueue']);
  });

  it('reports a failed candidate read without throwing', async () => {
    const { run } = deps({
      sweeps: [sweepRow(0)],
      purges: [{ data: 0 }],
      notes: { error: { message: 'timeout' } },
    });
    expect((await run()).failed).toEqual(['candidates']);
  });

  it('findStaleNotes counts ready notes separately', async () => {
    const fake = fakeAdmin({
      notes: {
        data: [
          noteRow(1, { status: 'ready', indexed_revision: 2, last_attempt_at: null }),
          noteRow(2, null),
        ],
      },
    });
    expect(await findStaleNotes({ admin: fake.admin, now: NOW })).toEqual({
      candidates: 1,
      ready: 1,
      ids: [noteRow(2, null).id],
    });
  });
});
