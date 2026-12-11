// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  BSB_LIVE_MAX_NOTES,
  gateBsbNotes,
  isBsbRowUsable,
  recheckBsbSnapshot,
} from '@/lib/ai/rag/bsb-live';
import { fakeSupabase } from '../eval/unified-rag/fake-supabase';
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
    rpcs: {
      bsb_source_is_eligible: () =>
        eligible === 'error'
          ? { data: null, error: { code: 'XX000' } }
          : { data: eligible, error: null },
    },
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
    ['a withdrawal', { revoked_at: '2026-12-10T00:00:00Z' }, true, 'missing'],
    ['a new revision', { content_revision: 4 }, true, 'stale_chunk'],
    [
      'a re-approval at a new version',
      { source_modified_at: '2026-12-01T00:00:00Z' },
      true,
      'stale_chunk',
    ],
    ['the DB rule turning false', {}, false, 'db_ineligible'],
  ] as const)(
    'drops the note on %s while Drive is being read',
    async (_label, patch, stillEligible, reason) => {
      const row = { ...base };
      let eligible = true;
      const fake = fakeSupabase({
        tables: { bsb_okf_sources: [row] },
        rpcs: { bsb_source_is_eligible: () => ({ data: eligible, error: null }) },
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
      expect(result.dropped.get(id)).toBe(reason);
    }
  );

  it('re-checks an approved snapshot for later handoffs, exact revision and version', async () => {
    const row = { ...base };
    const fake = admin([row]);
    const ref = { sourceId: id, version: String(base.source_modified_at), revision: 3 };
    expect((await recheckBsbSnapshot({ admin: fake.client, now }, [ref])).eligible.has(id)).toBe(
      true
    );
    row.content_revision = 4;
    const changed = await recheckBsbSnapshot({ admin: fake.client, now }, [ref]);
    expect(changed.eligible.size).toBe(0);
    expect(changed.dropped.get(id)).toBe('stale_chunk');
    row.content_revision = 3;
    row.revoked_at = '2026-12-10T00:00:00Z';
    expect((await recheckBsbSnapshot({ admin: fake.client, now }, [ref])).dropped.get(id)).toBe(
      'missing'
    );
  });
});
