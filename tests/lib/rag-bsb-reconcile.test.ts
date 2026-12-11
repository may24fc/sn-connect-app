// @vitest-environment node

import {
  CANDIDATE_MAX,
  PURGE_LIMIT,
  PURGE_MAX_RUNS,
  RECONCILE_MAX_PER_RUN,
  SWEEP_LIMIT,
  SWEEP_MAX_RUNS,
  findStaleNotes,
  isComplete,
  runErasure,
  runReconcile,
} from '@/lib/ai/rag/bsb-reconcile';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

/**
 * PR2 (D3), review round 1: the sweep repeats until a run reports `drained` (B3), the purge
 * until a short run, then the database picks stale notes oldest attempt first, at most 200 (S1).
 * Anything left undone is a failure the caller sees (S2). Every database call must carry an
 * abort signal. Round 2: the sweep passes its cursor from call to call and never logs it (R2-S1);
 * a busy sweep or purge (another runner holds it) is incomplete, never drained (R2-S2).
 */

type Reply = { data?: unknown; error?: { message: string } | null };

interface Scripted {
  sweeps?: Array<Reply>;
  purges?: Array<Reply>;
  candidates?: Reply;
}

function fakeAdmin(script: Scripted) {
  const calls: Array<{ name: string; bounded: boolean; payload?: unknown }> = [];
  const sweeps = [...(script.sweeps ?? [])];
  const purges = [...(script.purges ?? [])];
  const next = (name: string): Reply | undefined => {
    if (name === 'sweep_ineligible_bsb_content_v3') return sweeps.shift();
    if (name === 'purge_deleted_thread_answers_v2') return purges.shift();
    if (name === 'bsb_index_candidates') return script.candidates;
    return { error: { message: `unexpected ${name}` } };
  };
  const client = {
    rpc: (name: string, payload: unknown) => {
      const call = { name, bounded: false, payload };
      calls.push(call);
      return {
        abortSignal: (signal: AbortSignal) => {
          call.bounded = signal instanceof AbortSignal;
          const reply = next(name);
          return Promise.resolve({ data: reply?.data ?? null, error: reply?.error ?? null });
        },
      };
    },
  };
  return { admin: client as unknown as SupabaseClient, calls };
}

const sweepRow = (
  swept: number,
  skipped = 0,
  drained = swept + skipped < SWEEP_LIMIT,
  extra: { busy?: boolean; next_after?: string | null } = {}
) => ({
  data: [
    {
      sources_swept: swept,
      sources_skipped: skipped,
      chunks_deleted: swept * 3,
      answers_purged: 1,
      drained,
      busy: extra.busy ?? false,
      next_after: extra.next_after ?? null,
    },
  ],
});

const purgeRow = (purged: number, drained = purged < PURGE_LIMIT, busy = false) => ({
  data: [{ purged, drained, busy }],
});

const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const candidates = (ids: Array<string>, stale = ids.length, eligible = stale) => ({
  data: { eligible, stale, ids },
});

function deps(
  script: Scripted,
  overrides: { send?: ReturnType<typeof vi.fn>; deadline?: number } = {}
) {
  const fake = fakeAdmin(script);
  const log = vi.fn();
  const send = overrides.send ?? vi.fn(async () => ({ ids: [] }));
  const deadline = overrides.deadline ?? Date.now() + 50_000;
  return {
    fake,
    log,
    send,
    run: () => runReconcile({ admin: fake.admin, send, deadline, log }),
  };
}

describe('sweep loop (B3)', () => {
  it('repeats until a run reports drained, logging each run with sources_skipped', async () => {
    const { fake, log, run } = deps({
      sweeps: [sweepRow(150, 50), sweepRow(SWEEP_LIMIT), sweepRow(3, 0)],
      purges: [purgeRow(0)],
      candidates: candidates([]),
    });
    const report = await run();
    expect(report.sweepRuns).toHaveLength(3);
    expect(report.sweepIncomplete).toBe(false);
    expect(isComplete(report)).toBe(true);
    expect(
      fake.calls.filter((c) => c.name === 'sweep_ineligible_bsb_content_v3').map((c) => c.payload)
    ).toEqual(Array.from({ length: 3 }, () => ({ p_limit: SWEEP_LIMIT, p_after: null })));
    const sweepLogs = log.mock.calls.filter(([message]) => message === 'bsb index sweep run');
    expect(sweepLogs.map(([, counts]) => counts)).toEqual([
      {
        run: 1,
        sources_swept: 150,
        sources_skipped: 50,
        chunks_deleted: 450,
        answers_purged: 1,
        drained: false,
        busy: false,
      },
      {
        run: 2,
        sources_swept: 200,
        sources_skipped: 0,
        chunks_deleted: 600,
        answers_purged: 1,
        drained: false,
        busy: false,
      },
      {
        run: 3,
        sources_swept: 3,
        sources_skipped: 0,
        chunks_deleted: 9,
        answers_purged: 1,
        drained: true,
        busy: false,
      },
    ]);
  });

  it('does not trust a short run: a run that stopped early or skipped a lock is not drained', async () => {
    // 3 swept and 1 skipped is far below the limit, but the database says it is not drained.
    const { run } = deps({
      sweeps: [sweepRow(3, 1, false), sweepRow(0, 0, true)],
      purges: [purgeRow(0)],
      candidates: candidates([]),
    });
    const report = await run();
    expect(report.sweepRuns).toHaveLength(2);
    expect(report.sweepIncomplete).toBe(false);
  });

  it('flags the sweep incomplete when it never drains within SWEEP_MAX_RUNS', async () => {
    const { run } = deps({
      sweeps: Array.from({ length: SWEEP_MAX_RUNS + 2 }, () => sweepRow(2, 1, false)),
      purges: [purgeRow(0)],
      candidates: candidates([]),
    });
    const report = await run();
    expect(report.sweepRuns).toHaveLength(SWEEP_MAX_RUNS);
    expect(report.sweepIncomplete).toBe(true);
    expect(isComplete(report)).toBe(false);
  });

  it('stops when too little time is left: sweep and purge incomplete, reconcile skipped', async () => {
    const { run, fake } = deps(
      { sweeps: [sweepRow(1)], candidates: candidates([]) },
      { deadline: Date.now() + 1_000 }
    );
    const report = await run();
    expect(report.sweepIncomplete).toBe(true);
    expect(report.purgeIncomplete).toBe(true);
    expect(report.failed).toEqual(['reconcile_skipped']);
    expect(fake.calls).toHaveLength(0);
  });

  it('records a failed or malformed sweep and still runs the purge and the re-enqueue', async () => {
    for (const bad of [{ error: { message: 'lock timeout' } }, { data: [{ sources_swept: 1 }] }]) {
      const { run } = deps({
        sweeps: [bad],
        purges: [purgeRow(2)],
        candidates: candidates([id(1)]),
      });
      const report = await run();
      expect(report.failed).toEqual(['sweep']);
      expect(report.purgeRuns).toEqual([2]);
      expect(report.enqueued).toBe(1);
    }
  });

  it('repeats the purge while a run is full, up to PURGE_MAX_RUNS', async () => {
    const { run } = deps({
      sweeps: [sweepRow(0)],
      purges: Array.from({ length: PURGE_MAX_RUNS + 1 }, () => purgeRow(PURGE_LIMIT)),
      candidates: candidates([]),
    });
    const report = await run();
    expect(report.purgeRuns).toHaveLength(PURGE_MAX_RUNS);
    expect(report.purgeIncomplete).toBe(true);
    expect(isComplete(report)).toBe(false);
  });

  it('runErasure runs the sweep and purge only (the 6-hourly job)', async () => {
    const fake = fakeAdmin({ sweeps: [sweepRow(1)], purges: [purgeRow(0)] });
    const report = await runErasure({ admin: fake.admin, deadline: Date.now() + 50_000 });
    expect(fake.calls.map((c) => c.name)).toEqual([
      'sweep_ineligible_bsb_content_v3',
      'purge_deleted_thread_answers_v2',
    ]);
    expect(isComplete(report)).toBe(true);
  });

  it("R2-S1: passes each run's cursor to the next run and never logs it", async () => {
    const { fake, log, run } = deps({
      sweeps: [
        sweepRow(0, 0, false, { next_after: id(7) }),
        sweepRow(0, 0, false, { next_after: id(9) }),
        sweepRow(0, 0, true, { next_after: id(9) }),
      ],
      purges: [purgeRow(0)],
      candidates: candidates([]),
    });
    const report = await run();
    expect(isComplete(report)).toBe(true);
    expect(
      fake.calls
        .filter((c) => c.name === 'sweep_ineligible_bsb_content_v3')
        .map((c) => (c.payload as { p_after: string | null }).p_after)
    ).toEqual([null, id(7), id(9)]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(id(7));
    expect(JSON.stringify(report)).not.toContain(id(7));
  });

  it('R2-S2: a busy sweep stops at once and is incomplete, not drained', async () => {
    const { fake, run } = deps({
      sweeps: [sweepRow(0, 0, false, { busy: true }), sweepRow(0)],
      purges: [purgeRow(0)],
      candidates: candidates([]),
    });
    const report = await run();
    expect(fake.calls.filter((c) => c.name === 'sweep_ineligible_bsb_content_v3')).toHaveLength(1);
    expect(report.sweepIncomplete).toBe(true);
    expect(report.failed).toEqual([]);
    expect(isComplete(report)).toBe(false);
  });

  it('R2-S2: a busy purge (another runner holds it) is incomplete, even after purging 0', async () => {
    const { fake, run } = deps({
      sweeps: [sweepRow(0)],
      purges: [purgeRow(0, false, true), purgeRow(0)],
      candidates: candidates([]),
    });
    const report = await run();
    expect(fake.calls.filter((c) => c.name === 'purge_deleted_thread_answers_v2')).toHaveLength(1);
    expect(report.purgeRuns).toEqual([0]);
    expect(report.purgeIncomplete).toBe(true);
    expect(isComplete(report)).toBe(false);
  });

  it('R2-S2: the purge trusts the database drained flag, not the row count', async () => {
    const { run } = deps({
      sweeps: [sweepRow(0)],
      purges: [purgeRow(3, false), purgeRow(PURGE_LIMIT, true)],
      candidates: candidates([]),
    });
    const report = await run();
    expect(report.purgeRuns).toEqual([3, PURGE_LIMIT]);
    expect(report.purgeIncomplete).toBe(false);
  });

  it('records a malformed purge reply (the old integer shape) as a failure', async () => {
    const { run } = deps({
      sweeps: [sweepRow(0)],
      purges: [{ data: 0 }],
      candidates: candidates([]),
    });
    expect((await run()).failed).toEqual(['purge']);
  });

  it('bounds every database call with an abort signal', async () => {
    const { run, fake } = deps({
      sweeps: [sweepRow(SWEEP_LIMIT), sweepRow(0)],
      purges: [purgeRow(0)],
      candidates: candidates([id(1)]),
    });
    await run();
    expect(fake.calls.length).toBe(4);
    expect(fake.calls.every((call) => call.bounded)).toBe(true);
  });
});

describe('re-enqueue (S1, S2)', () => {
  it('sends the database-chosen ids in its order, with reason reconcile', async () => {
    const ids = [id(4), id(3), id(2)];
    const { run, send, fake } = deps({
      sweeps: [sweepRow(0)],
      purges: [purgeRow(0)],
      candidates: candidates(ids, 3, 5),
    });
    const report = await run();
    expect(fake.calls.find((c) => c.name === 'bsb_index_candidates')?.payload).toEqual({
      p_limit: RECONCILE_MAX_PER_RUN,
      p_source_ids: null,
    });
    expect(report.candidates).toBe(3);
    expect(report.enqueued).toBe(3);
    const events = send.mock.calls[0]?.[0] as Array<{
      name: string;
      data: { sourceId: string; reason: string };
    }>;
    expect(events.map((event) => event.data.sourceId)).toEqual(ids);
    expect(events.every((event) => event.name === 'bsb/source.index.requested')).toBe(true);
    expect(events.every((event) => event.data.reason === 'reconcile')).toBe(true);
  });

  it(`enqueues at most ${RECONCILE_MAX_PER_RUN} per run, in batches of 100`, async () => {
    const ids = Array.from({ length: RECONCILE_MAX_PER_RUN }, (_, i) => id(i + 1));
    const { run, send } = deps({
      sweeps: [sweepRow(0)],
      purges: [purgeRow(0)],
      candidates: candidates(ids, RECONCILE_MAX_PER_RUN + 50),
    });
    const report = await run();
    expect(report.candidates).toBe(RECONCILE_MAX_PER_RUN + 50);
    expect(report.enqueued).toBe(RECONCILE_MAX_PER_RUN);
    expect(send.mock.calls.map((call) => (call[0] as Array<unknown>).length)).toEqual([100, 100]);
  });

  it('never asks the database for more than CANDIDATE_MAX ids, and restricts to given ids', async () => {
    const fake = fakeAdmin({ candidates: candidates([id(1)]) });
    await findStaleNotes({ admin: fake.admin, sourceIds: [id(1)] }, 50_000);
    expect(fake.calls[0]?.payload).toEqual({ p_limit: CANDIDATE_MAX, p_source_ids: [id(1)] });
  });

  it('rejects a candidate reply with more ids than the cap or a malformed id', async () => {
    for (const bad of [
      candidates(Array.from({ length: CANDIDATE_MAX + 1 }, (_, i) => id(i))),
      candidates(['not-a-uuid']),
    ]) {
      const fake = fakeAdmin({ candidates: bad });
      await expect(findStaleNotes({ admin: fake.admin })).rejects.toThrow('candidate read failed');
    }
  });

  it('stops enqueueing after a failed send and reports it', async () => {
    const send = vi.fn(async () => {
      throw new Error('inngest down');
    });
    const { run } = deps(
      { sweeps: [sweepRow(0)], purges: [purgeRow(0)], candidates: candidates([id(1)]) },
      { send }
    );
    const report = await run();
    expect(report.enqueued).toBe(0);
    expect(report.failed).toEqual(['enqueue']);
  });

  it('S2: a send batch skipped for lack of time is a failure, not a quiet success', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => id(i + 1));
    let now = 1_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const send = vi.fn(async () => {
      now += 46_000; // the first batch leaves under the 5 s a send needs
      return { ids: [] };
    });
    try {
      const fake = fakeAdmin({
        sweeps: [sweepRow(0)],
        purges: [purgeRow(0)],
        candidates: candidates(ids),
      });
      const report = await runReconcile({ admin: fake.admin, send, deadline: now + 50_000 });
      expect(report.enqueued).toBe(100);
      expect(report.failed).toEqual(['enqueue_skipped']);
      expect(isComplete(report)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('reports a failed candidate read without throwing', async () => {
    const { run } = deps({
      sweeps: [sweepRow(0)],
      purges: [purgeRow(0)],
      candidates: { error: { message: 'timeout' } },
    });
    expect((await run()).failed).toEqual(['candidates']);
  });

  it('findStaleNotes reports ready notes as eligible minus stale', async () => {
    const fake = fakeAdmin({ candidates: candidates([id(2)], 1, 2) });
    expect(await findStaleNotes({ admin: fake.admin })).toEqual({
      candidates: 1,
      ready: 1,
      ids: [id(2)],
    });
  });
});
