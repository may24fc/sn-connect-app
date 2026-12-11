// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  BSB_LIVE_MAX_NOTES,
  gateBsbNotes,
  isBsbRowUsable,
  recheckBsbSnapshot,
  recheckBsbSnapshotSet,
} from '@/lib/ai/rag/bsb-live';
import { fakeSupabase, snapshotRpc, snapshotSetRpc } from '../eval/unified-rag/fake-supabase';
import { NOTES, noteRow } from '../eval/unified-rag/fixtures';

const [b1] = NOTES;
if (!b1) throw new Error('fixture missing');
const base = noteRow(b1);
const id = String(base.id);
const fileId = String(base.drive_file_id);
const now = () => new Date('2026-12-11T00:00:00Z');

function admin(rows: Array<Record<string, unknown>>, eligible: boolean | 'error' = true) {
  return fakeSupabase({
    tables: { bsb_okf_sources: rows },
    rpcs: { bsb_source_snapshot_is_eligible: snapshotRpc(rows, eligible) },
  });
}

const sameVersion = vi.fn(async () => '2026-03-10T09:00:00.000Z');

describe('isBsbRowUsable', () => {
  it('requires tenant, approval, no revocation and isPublishable', () => {
    expect(isBsbRowUsable(base, now())).toBe(true);
    expect(isBsbRowUsable({ ...base, tenant_key: 'other' }, now())).toBe(false);
    expect(isBsbRowUsable({ ...base, decision: 'pending' }, now())).toBe(false);
    expect(isBsbRowUsable({ ...base, revoked_at: '2026-06-01T00:00:00Z' }, now())).toBe(false);
    expect(isBsbRowUsable({ ...base, expires_at: '2026-12-10T00:00:00Z' }, now())).toBe(false);
    expect(
      isBsbRowUsable({ ...base, okf: { version: '0.2', sourceText: 'short', facts: [] } }, now())
    ).toBe(false);
  });
});

describe('gateBsbNotes', () => {
  it('passes a current, eligible note and returns its text and revision', async () => {
    const result = await gateBsbNotes(
      { admin: admin([base]).client, readVersion: sameVersion, now },
      [{ sourceId: id, version: '2026-03-10T09:00:00+00:00', revision: 3 }]
    );
    expect(result.dropped.size).toBe(0);
    expect(result.live.get(id)).toMatchObject({ revision: 3, title: b1.title });
    expect(result.live.get(id)?.okf.sourceText).toBe(b1.sourceText);
    expect(sameVersion).toHaveBeenCalledWith(fileId, {
      timeoutMs: 2_500,
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    ['missing', [], true, sameVersion, {}],
    ['not_publishable', [{ ...base, processor: 'other' }], true, sameVersion, {}],
    ['stale_chunk', [base], true, sameVersion, { revision: 2 }],
    ['stale_chunk', [base], true, sameVersion, { version: '2026-01-01T00:00:00Z' }],
    ['db_ineligible', [base], false, sameVersion, {}],
    ['db_ineligible', [base], 'error', sameVersion, {}],
    ['drive_changed', [base], true, async (): Promise<string> => '2026-04-01T00:00:00.000Z', {}],
    [
      'drive_unavailable',
      [base],
      true,
      async (): Promise<string> => {
        throw new Error('The configured source is unavailable');
      },
      {},
    ],
  ] as const)('drops %s', async (reason, rows, eligible, readVersion, expectation) => {
    const result = await gateBsbNotes(
      { admin: admin([...rows], eligible).client, readVersion, now },
      [{ sourceId: id, ...expectation }]
    );
    expect(result.live.size).toBe(0);
    expect(result.dropped.get(id)).toBe(reason);
  });

  it('fails closed when Drive does not answer in time', async () => {
    const result = await gateBsbNotes(
      { admin: admin([base]).client, readVersion: () => new Promise(() => {}), now, timeoutMs: 20 },
      [{ sourceId: id }]
    );
    expect(result.dropped.get(id)).toBe('drive_unavailable');
  });

  it('checks at most 6 notes, in order, and each note once', async () => {
    const ids = Array.from(
      { length: 8 },
      (_, i) => `0e1a3c51-4444-4d54-9d54-${String(i).padStart(12, '0')}`
    );
    const rows = ids.map((noteId) => ({ ...base, id: noteId }));
    const readVersion = vi.fn(sameVersion);
    const result = await gateBsbNotes({ admin: admin(rows).client, readVersion, now }, [
      ...ids.map((sourceId) => ({ sourceId })),
      { sourceId: ids[0] as string },
    ]);
    expect(result.live.size).toBe(BSB_LIVE_MAX_NOTES);
    expect([...result.dropped.entries()]).toEqual([
      [ids[6], 'over_limit'],
      [ids[7], 'over_limit'],
    ]);
    expect(readVersion).toHaveBeenCalledTimes(BSB_LIVE_MAX_NOTES);
  });
});

describe('B2: the DB and Drive checks approve one snapshot', () => {
  it.each([
    ['a withdrawal', { revoked_at: '2026-12-10T00:00:00Z' }, true],
    ['a new revision', { content_revision: 4 }, true],
    ['a re-approval at a new version', { source_modified_at: '2026-12-01T00:00:00Z' }, true],
    ['the DB rule turning false', {}, false],
  ] as const)(
    'drops the note on %s while Drive is being read',
    async (_label, patch, stillEligible) => {
      const row = { ...base };
      let eligible = true;
      const fake = fakeSupabase({
        tables: { bsb_okf_sources: [row] },
        rpcs: { bsb_source_snapshot_is_eligible: snapshotRpc([row], () => eligible) },
      });
      const readVersion = vi.fn(async () => {
        Object.assign(row, patch);
        eligible = stillEligible;
        return '2026-03-10T09:00:00.000Z';
      });
      const result = await gateBsbNotes({ admin: fake.client, readVersion, now }, [
        { sourceId: id },
      ]);
      expect(readVersion).toHaveBeenCalledTimes(1);
      expect(result.live.size).toBe(0);
      expect(result.dropped.get(id)).toBe('db_ineligible');
    }
  );

  it('binds the final DB verdict to the snapshot read, in one statement after Drive', async () => {
    const fake = admin([{ ...base }]);
    const result = await gateBsbNotes({ admin: fake.client, readVersion: sameVersion, now }, [
      { sourceId: id },
    ]);
    expect(result.live.has(id)).toBe(true);
    const rpcs = fake.calls.filter((call) => call.kind === 'rpc');
    expect(rpcs).toEqual([
      {
        kind: 'rpc',
        name: 'bsb_source_snapshot_is_eligible',
        args: { p_source_id: id, p_revision: 3, p_version: String(base.source_modified_at) },
      },
    ]);
    // The row read comes first; the snapshot statement is the last DB call.
    expect(fake.calls.at(-1)?.name).toBe('bsb_source_snapshot_is_eligible');
  });

  const ref = { sourceId: id, version: String(base.source_modified_at), revision: 3 };

  it('rechecks an approved snapshot for later handoffs: exact revision and version', async () => {
    const row = { ...base };
    const fake = admin([row]);
    const recheck = () => recheckBsbSnapshot({ admin: fake.client, now }, [ref]);
    expect((await recheck()).eligible.has(id)).toBe(true);
    row.content_revision = 4;
    expect((await recheck()).dropped.get(id)).toBe('db_ineligible');
    row.content_revision = 3;
    row.revoked_at = '2026-12-10T00:00:00Z';
    expect((await recheck()).dropped.get(id)).toBe('db_ineligible');
  });

  it('rechecks Drive too when given the file, with the gate timeout and signal', async () => {
    const fake = admin([{ ...base }]);
    const moved = vi.fn(async (): Promise<string> => '2026-04-01T00:00:00.000Z');
    const result = await recheckBsbSnapshot({ admin: fake.client, now, readVersion: moved }, [
      { ...ref, driveFileId: fileId },
    ]);
    expect(moved).toHaveBeenCalledTimes(1);
    expect(moved).toHaveBeenCalledWith(fileId, {
      timeoutMs: 2_500,
      signal: expect.any(AbortSignal),
    });
    expect(result.dropped.get(id)).toBe('drive_changed');
    // Drive failed first, so no DB statement was needed.
    expect(fake.calls.some((call) => call.kind === 'rpc')).toBe(false);
  });

  it('skips Drive for a DB-only recheck (after the quota check)', async () => {
    const readVersion = vi.fn(sameVersion);
    const result = await recheckBsbSnapshot(
      { admin: admin([{ ...base }]).client, now, readVersion },
      [ref]
    );
    expect(result.eligible.has(id)).toBe(true);
    expect(readVersion).not.toHaveBeenCalled();
  });
});

describe('B2 (re-check): one statement for every note in a model request', () => {
  const [, b2] = NOTES;
  if (!b2) throw new Error('fixture missing');
  const rowA = () => ({ ...base });
  const rowB = () => noteRow(b2);
  const refOf = (row: Record<string, unknown>) => ({
    sourceId: String(row.id),
    version: String(row.source_modified_at),
    revision: Number(row.content_revision),
    driveFileId: String(row.drive_file_id),
  });
  function setAdmin(rows: Array<Record<string, unknown>>) {
    return fakeSupabase({
      tables: { bsb_okf_sources: rows },
      rpcs: { bsb_sources_snapshot_eligible: snapshotSetRpc(rows) },
    });
  }

  it('revokes note A between the two Drive reads: the set fails', async () => {
    const a = rowA();
    const b = rowB();
    const fake = setAdmin([a, b]);
    const order: Array<string> = [];
    const readVersion = vi.fn(async (file: string) => {
      if (file === a.drive_file_id) {
        order.push('drive A');
        return String(a.source_modified_at);
      }
      // A's read has answered; A is revoked while B's read is still pending.
      await new Promise((resolve) => setTimeout(resolve, 5));
      a.revoked_at = '2026-12-10T00:00:00Z';
      order.push('revoke A', 'drive B');
      return String(b.source_modified_at);
    });
    const result = await recheckBsbSnapshotSet({ admin: fake.client, now, readVersion }, [
      refOf(a),
      refOf(b),
    ]);
    expect(order).toEqual(['drive A', 'revoke A', 'drive B']);
    expect(result).toMatchObject({ ok: false, dbIneligible: true });
    // Exactly one statement, after both reads, carrying both snapshots.
    const rpcs = fake.calls.filter((call) => call.kind === 'rpc');
    expect(rpcs.map((call) => call.name)).toEqual(['bsb_sources_snapshot_eligible']);
    expect(rpcs[0]?.args?.p_snapshots).toHaveLength(2);
  });

  it('passes when every note is current, with one statement', async () => {
    const a = rowA();
    const b = rowB();
    const fake = setAdmin([a, b]);
    const readVersion = vi.fn(async (file: string) =>
      String((file === a.drive_file_id ? a : b).source_modified_at)
    );
    const result = await recheckBsbSnapshotSet({ admin: fake.client, now, readVersion }, [
      refOf(a),
      refOf(b),
    ]);
    expect(result.ok).toBe(true);
    expect(fake.calls.filter((call) => call.kind === 'rpc')).toHaveLength(1);
  });

  it('makes no DB call when a Google Doc changed, and fails closed', async () => {
    const a = rowA();
    const fake = setAdmin([a]);
    const moved = vi.fn(async () => '2027-01-01T00:00:00.000Z');
    const result = await recheckBsbSnapshotSet({ admin: fake.client, now, readVersion: moved }, [
      refOf(a),
    ]);
    expect(result.ok).toBe(false);
    expect(result.dropped.get(String(a.id))).toBe('drive_changed');
    expect(fake.calls.some((call) => call.kind === 'rpc')).toBe(false);
  });

  it('fails closed for an empty set, a note without a Google Doc id, or a DB error', async () => {
    const a = rowA();
    expect((await recheckBsbSnapshotSet({ admin: setAdmin([a]).client, now }, [])).ok).toBe(false);
    const { driveFileId: _omit, ...noFile } = refOf(a);
    expect((await recheckBsbSnapshotSet({ admin: setAdmin([a]).client, now }, [noFile])).ok).toBe(
      false
    );
    const broken = fakeSupabase({
      tables: { bsb_okf_sources: [a] },
      rpcs: { bsb_sources_snapshot_eligible: snapshotSetRpc([a], 'error') },
    });
    expect(
      (
        await recheckBsbSnapshotSet({ admin: broken.client, now, readVersion: sameVersion }, [
          refOf(a),
        ])
      ).ok
    ).toBe(false);
  });
});
