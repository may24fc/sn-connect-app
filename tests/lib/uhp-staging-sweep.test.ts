import { randomUUID } from 'node:crypto';
import {
  type StagingListEntry,
  type StagingSweepStorage,
  UHP_STAGING_MAX_AGE_MS,
  UHP_STAGING_SCOPE,
  isAuthorizedCronRequest,
  isOlderThanMaxAge,
  isSweepableUhpStagedPath,
  sweepUhpStagedUploads,
} from '@/lib/storage/uhp-staging-sweep';
import { describe, expect, it, vi } from 'vitest';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-10T12:00:00.000Z');
const OLD = new Date(NOW.getTime() - 25 * 3600_000).toISOString();
const YOUNG = new Date(NOW.getTime() - 3600_000).toISOString();

describe('constants', () => {
  it('uses the uhp scope and a 24h window', () => {
    expect(UHP_STAGING_SCOPE).toBe('uhp');
    expect(UHP_STAGING_MAX_AGE_MS).toBe(86_400_000);
  });
});

describe('isSweepableUhpStagedPath', () => {
  const u = uid(1);
  const f = uid(2);
  it('accepts a UHP path', () => {
    expect(isSweepableUhpStagedPath(`${u}/uhp/${f}-shot.png`)).toBe(true);
    expect(isSweepableUhpStagedPath(`${u}/uhp/${f}-a_b.c-d.PNG`)).toBe(true);
  });
  it.each([
    ['unscoped', `${uid(1)}/${uid(2)}-a.png`],
    ['non-uuid first segment', `user-1/uhp/${uid(2)}-a.png`],
    ['uhp in wrong position', `${uid(1)}/${uid(2)}-a.png/uhp`],
    ['uhp as first segment', `uhp/${uid(1)}/${uid(2)}-a.png`],
    ['deeper path', `${uid(1)}/uhp/x/${uid(2)}-a.png`],
    ['dot-dot', `${uid(1)}/uhp/../${uid(2)}-a.png`],
    ['dot-dot filename', `${uid(1)}/uhp/${uid(2)}-..`.replace('-..', '-/../x')],
    ['other feature folder', `${uid(1)}/receipts/${uid(2)}-a.png`],
    ['look-alike folder', `${uid(1)}/uhp2/${uid(2)}-a.png`],
    ['uppercase scope', `${uid(1)}/UHP/${uid(2)}-a.png`],
    ['non-uuid file prefix', `${uid(1)}/uhp/abc-a.png`],
    ['empty name', `${uid(1)}/uhp/${uid(2)}-`],
    ['bad chars in name', `${uid(1)}/uhp/${uid(2)}-a b.png`],
    ['empty string', ''],
    ['trailing newline', `${uid(1)}/uhp/${uid(2)}-a.png\n`],
  ])('rejects %s', (_label, p) => {
    expect(isSweepableUhpStagedPath(p)).toBe(false);
  });
});

describe('isOlderThanMaxAge', () => {
  it('is true only when strictly older than 24h', () => {
    expect(isOlderThanMaxAge(new Date(NOW.getTime() - 24 * 3600_000 - 1).toISOString(), NOW)).toBe(
      true
    );
    expect(isOlderThanMaxAge(new Date(NOW.getTime() - 24 * 3600_000).toISOString(), NOW)).toBe(
      false
    );
    expect(isOlderThanMaxAge(YOUNG, NOW)).toBe(false);
  });
  it('is false for missing or invalid timestamps', () => {
    expect(isOlderThanMaxAge(null, NOW)).toBe(false);
    expect(isOlderThanMaxAge(undefined, NOW)).toBe(false);
    expect(isOlderThanMaxAge('', NOW)).toBe(false);
    expect(isOlderThanMaxAge('not-a-date', NOW)).toBe(false);
  });
});

const SECRET = randomUUID();

describe('isAuthorizedCronRequest', () => {
  it('accepts the exact bearer secret', () => {
    expect(isAuthorizedCronRequest(`Bearer ${SECRET}`, SECRET)).toBe(true);
  });
  it.each([
    ['no secret configured', `Bearer ${randomUUID()}`, undefined],
    ['empty secret configured', 'Bearer ', ''],
    ['missing header', null, SECRET],
    ['wrong secret', `Bearer ${randomUUID()}`, SECRET],
    ['wrong length secret', `Bearer ${SECRET}-longer`, SECRET],
    ['wrong scheme', `Basic ${SECRET}`, SECRET],
    ['bare secret', SECRET, SECRET],
  ])('rejects %s', (_l, header, secret) => {
    expect(isAuthorizedCronRequest(header, secret)).toBe(false);
  });
});

function listEntries(store: Map<string, string | null>, prefix: string): StagingListEntry[] {
  const entries = new Map<string, StagingListEntry>();
  for (const [p, created] of store) {
    const rest = prefix === '' ? p : p.startsWith(`${prefix}/`) ? p.slice(prefix.length + 1) : null;
    if (rest === null) continue;
    const seg = rest.split('/')[0] ?? '';
    const isFolder = prefix === '' || rest.includes('/');
    entries.set(
      seg,
      isFolder ? { name: seg, id: null } : { name: seg, id: `id-${seg}`, created_at: created }
    );
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** In-memory fake bucket with real paging semantics. */
function fakeStorage(objects: { path: string; created_at: string | null }[]) {
  const store = new Map(objects.map((o) => [o.path, o.created_at]));
  const removeCalls: string[][] = [];
  const failRemoveFor = new Set<string>();
  const failListPrefix = new Set<string>();
  const listCalls: { prefix: string; offset: number }[] = [];
  const storage: StagingSweepStorage = {
    async list(prefix, { limit, offset }) {
      listCalls.push({ prefix, offset });
      if (failListPrefix.has(prefix)) return { data: null, error: new Error('list failed') };
      const all = listEntries(store, prefix);
      return { data: all.slice(offset, offset + limit), error: null };
    },
    async remove(paths) {
      removeCalls.push(paths);
      if (paths.some((p) => failRemoveFor.has(p))) return { error: new Error('remove failed') };
      for (const p of paths) store.delete(p);
      return { error: null };
    },
  };
  return { storage, store, removeCalls, failRemoveFor, failListPrefix, listCalls };
}

const uhp = (u: string, n: number, created: string | null = OLD) => ({
  path: `${u}/uhp/${uid(100000 + n)}-f${n}.png`,
  created_at: created,
});

describe('sweepUhpStagedUploads', () => {
  it('deletes old UHP objects and never touches others', async () => {
    const u = uid(1);
    const unscoped = { path: `${u}/${uid(900)}-b.png`, created_at: OLD };
    const young = uhp(u, 2, YOUNG);
    const nullAge = uhp(u, 3, null);
    const other = { path: `${u}/receipts/${uid(901)}-c.png`, created_at: OLD };
    const old = uhp(u, 1);
    const f = fakeStorage([old, unscoped, young, nullAge, other]);
    f.store.set('not-a-uuid/uhp/x', OLD);
    const res = await sweepUhpStagedUploads(f.storage, { now: NOW });
    expect(res).toEqual({
      foldersScanned: 1,
      candidates: 1,
      deleted: 1,
      failed: 0,
      indeterminate: 0,
      capped: false,
      nextOffset: 0,
    });
    expect(f.removeCalls.flat()).toEqual([old.path]);
    expect(f.store.has(unscoped.path)).toBe(true);
    expect(f.store.has(young.path)).toBe(true);
    expect(f.store.has(nullAge.path)).toBe(true);
    expect(f.store.has(other.path)).toBe(true);
  });

  it('pages >100 root folders and >100 objects in one folder, skipping none', async () => {
    const objs = [];
    for (let i = 1; i <= 250; i++) objs.push(uhp(uid(i), i));
    const big = uid(1000);
    for (let i = 0; i < 250; i++) objs.push(uhp(big, 5000 + i));
    const f = fakeStorage(objs);
    const res = await sweepUhpStagedUploads(f.storage, {
      now: NOW,
      maxDeletions: 10_000,
      maxFolders: 10_000,
      maxPerFolder: 10_000,
    });
    expect(res.foldersScanned).toBe(251);
    expect(res.candidates).toBe(500);
    expect(res.deleted).toBe(500);
    expect(res.failed).toBe(0);
    expect(res.capped).toBe(false);
    expect(f.store.size).toBe(0);
    expect(Math.max(...f.removeCalls.map((c) => c.length))).toBeLessThanOrEqual(100);
  });

  it('caps at maxDeletions', async () => {
    const f = fakeStorage(Array.from({ length: 30 }, (_, i) => uhp(uid(1), i)));
    const res = await sweepUhpStagedUploads(f.storage, { now: NOW, maxDeletions: 10 });
    expect(res.deleted).toBe(10);
    expect(res.capped).toBe(true);
    expect(f.store.size).toBe(20);
  });

  it('caps at maxFolders', async () => {
    const f = fakeStorage(Array.from({ length: 10 }, (_, i) => uhp(uid(i + 1), i)));
    const res = await sweepUhpStagedUploads(f.storage, { now: NOW, maxFolders: 3 });
    expect(res.foldersScanned).toBe(3);
    expect(res.capped).toBe(true);
    expect(f.store.size).toBe(7);
  });

  it('counts a failed remove chunk and keeps going', async () => {
    const objs = Array.from({ length: 5 }, (_, i) => uhp(uid(1), i));
    const f = fakeStorage(objs);
    f.failRemoveFor.add(objs.map((o) => o.path)[0] ?? '');
    const res = await sweepUhpStagedUploads(f.storage, { now: NOW });
    expect(res.failed).toBe(5);
    expect(res.deleted).toBe(0);
    expect(res.candidates).toBe(5);
  });

  it('counts a folder list error as one failure and skips that folder', async () => {
    const f = fakeStorage([uhp(uid(1), 1), uhp(uid(2), 2)]);
    f.failListPrefix.add(`${uid(1)}/uhp`);
    const res = await sweepUhpStagedUploads(f.storage, { now: NOW });
    expect(res.failed).toBe(1);
    expect(res.deleted).toBe(1);
  });

  it('throws on a root list error', async () => {
    const f = fakeStorage([]);
    f.failListPrefix.add('');
    await expect(sweepUhpStagedUploads(f.storage, { now: NOW })).rejects.toBeDefined();
  });

  it('never calls remove when nothing is eligible', async () => {
    const f = fakeStorage([
      uhp(uid(1), 1, YOUNG),
      { path: `${uid(1)}/${uid(2)}-a.png`, created_at: OLD },
    ]);
    const remove = vi.spyOn(f.storage, 'remove');
    const res = await sweepUhpStagedUploads(f.storage, { now: NOW });
    expect(remove).not.toHaveBeenCalled();
    expect(res.deleted).toBe(0);
  });

  it('stops with capped true once the clock reaches the deadline', async () => {
    const f = fakeStorage(Array.from({ length: 6 }, (_, i) => uhp(uid(i + 1), i)));
    let t = 0;
    // Each clock read advances 1ms; the deadline allows only a couple of checks.
    const res = await sweepUhpStagedUploads(f.storage, {
      now: NOW,
      deadline: 3,
      clock: () => t++,
    });
    expect(res.capped).toBe(true);
    expect(f.store.size).toBeGreaterThan(0);
    expect(res.deleted).toBeLessThan(6);
  });

  it('does not cap when the deadline is never reached', async () => {
    const f = fakeStorage([uhp(uid(1), 1)]);
    const res = await sweepUhpStagedUploads(f.storage, {
      now: NOW,
      deadline: 1_000_000,
      clock: () => 0,
    });
    expect(res.capped).toBe(false);
    expect(res.deleted).toBe(1);
  });

  describe('resume across runs', () => {
    it('makes progress across capped runs until the last folder is swept, then wraps to 0', async () => {
      const objs = [1, 2, 3, 4].map((n) => uhp(uid(n), n, YOUNG));
      const target = uhp(uid(5), 5);
      objs.push(target);
      objs.push({ path: `${uid(1)}/${uid(950)}-u.png`, created_at: OLD });
      const f = fakeStorage(objs);
      let startOffset = 0;
      let runs = 0;
      let last = { nextOffset: -1, capped: false };
      while (f.store.has(target.path) && runs < 3) {
        runs++;
        last = await sweepUhpStagedUploads(f.storage, { now: NOW, maxFolders: 2, startOffset });
        if (runs === 1) {
          expect(last.capped).toBe(true);
          expect(last.nextOffset).toBe(2);
        }
        startOffset = last.nextOffset;
      }
      expect(f.store.has(target.path)).toBe(false);
      expect(runs).toBeLessThanOrEqual(3);
      expect(last.nextOffset).toBe(0);
      expect(f.store.size).toBe(5);
    });

    it('advances the offset past a non-UUID root entry', async () => {
      const aged = (name: string) => ({
        data: [{ name, id: 'x', created_at: OLD }] as StagingListEntry[],
        error: null,
      });
      const listed: string[] = [];
      const storage: StagingSweepStorage = {
        async list(prefix, { offset }) {
          if (prefix === '') {
            const root: StagingListEntry[] = [
              { name: 'junk-folder', id: null },
              { name: uid(1), id: null },
              { name: uid(2), id: null },
            ];
            return { data: root.slice(offset, offset + 100), error: null };
          }
          listed.push(prefix);
          return aged(`${uid(100)}-a.png`);
        },
        async remove() {
          return { error: null };
        },
      };
      const res = await sweepUhpStagedUploads(storage, { now: NOW, maxFolders: 1 });
      expect(listed).toEqual([`${uid(1)}/uhp`]);
      expect(res.capped).toBe(true);
      expect(res.nextOffset).toBe(2);
    });

    it('restarts once from 0 when startOffset is past the end', async () => {
      const old = uhp(uid(1), 1);
      const f = fakeStorage([old, uhp(uid(2), 2)]);
      const res = await sweepUhpStagedUploads(f.storage, { now: NOW, startOffset: 50 });
      expect(res.deleted).toBe(2);
      expect(res.nextOffset).toBe(0);
      expect(f.store.has(old.path)).toBe(false);
    });
  });

  it('caps one folder with maxPerFolder so it cannot take the whole run', async () => {
    const a = uid(1);
    const b = uid(2);
    const objs = Array.from({ length: 500 }, (_, i) => uhp(a, i));
    const bObj = uhp(b, 9000);
    const f = fakeStorage([...objs, bObj]);
    const res = await sweepUhpStagedUploads(f.storage, { now: NOW, maxPerFolder: 200 });
    expect(res.deleted).toBe(201);
    expect(res.capped).toBe(true);
    expect(f.store.has(bObj.path)).toBe(false);
    expect(f.store.size).toBe(300);
  });

  it('stops mid-folder when the deadline passes during pagination and points at that folder', async () => {
    const objs = [
      uhp(uid(1), 1, YOUNG),
      ...Array.from({ length: 250 }, (_, i) => uhp(uid(2), i + 10)),
    ];
    const f = fakeStorage(objs);
    let calls = 0;
    const counting: StagingSweepStorage = {
      list: (prefix, o) => {
        calls++;
        return f.storage.list(prefix, o);
      },
      remove: (paths) => f.storage.remove(paths),
    };
    const res = await sweepUhpStagedUploads(counting, {
      now: NOW,
      deadline: 3,
      clock: () => calls,
    });
    expect(res.capped).toBe(true);
    expect(res.nextOffset).toBe(1);
    expect(f.store.size).toBe(251);
  });

  describe('hung storage calls', () => {
    const never = () => new Promise<never>(() => {});

    it('returns within the budget when a folder list hangs', async () => {
      const f = fakeStorage([uhp(uid(1), 1)]);
      const storage: StagingSweepStorage = {
        list: (prefix, o) => (prefix === '' ? f.storage.list(prefix, o) : never()),
        remove: f.storage.remove,
      };
      const t0 = Date.now();
      const res = await sweepUhpStagedUploads(storage, { now: NOW, deadline: Date.now() + 80 });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(res.capped).toBe(true);
      expect(res.deleted).toBe(0);
      expect(res.nextOffset).toBe(0);
    });

    it('counts a hung remove as indeterminate and stops the run', async () => {
      const objs = [uhp(uid(1), 1), uhp(uid(2), 2)];
      const f = fakeStorage(objs);
      const storage: StagingSweepStorage = { list: f.storage.list, remove: () => never() };
      const t0 = Date.now();
      const res = await sweepUhpStagedUploads(storage, { now: NOW, deadline: Date.now() + 80 });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(res.capped).toBe(true);
      expect(res.indeterminate).toBe(1);
      expect(res.failed).toBe(0);
      expect(res.deleted).toBe(0);
      expect(f.store.size).toBe(2);
    });
  });

  describe('listing cap and folder budget', () => {
    it('skips a heavy folder after maxPagesPerFolder pages and still sweeps the next one', async () => {
      const heavy = uid(1);
      const objs = Array.from({ length: 30 }, (_, i) => uhp(heavy, i, YOUNG));
      const target = uhp(uid(2), 500);
      const f = fakeStorage([...objs, target]);
      const res = await sweepUhpStagedUploads(f.storage, {
        now: NOW,
        pageSize: 5,
        maxPagesPerFolder: 2,
      });
      expect(f.store.has(target.path)).toBe(false);
      expect(res.deleted).toBe(1);
      expect(res.capped).toBe(true);
      expect(res.nextOffset).toBe(0);
      const heavyListed = f.listCalls.filter((c) => c.prefix === `${heavy}/uhp`).length;
      expect(heavyListed).toBe(2);
    });

    it('moves the cursor past the heavy folder when capped by maxFolders', async () => {
      const objs = Array.from({ length: 30 }, (_, i) => uhp(uid(1), i, YOUNG));
      const f = fakeStorage([...objs, uhp(uid(2), 500), uhp(uid(3), 501)]);
      const res = await sweepUhpStagedUploads(f.storage, {
        now: NOW,
        pageSize: 5,
        maxPagesPerFolder: 2,
        maxFolders: 1,
      });
      expect(res.capped).toBe(true);
      expect(res.nextOffset).toBe(1);
    });

    it('never treats the _uhp-sweep cursor entry as a user folder', async () => {
      const listed: string[] = [];
      const storage: StagingSweepStorage = {
        async list(prefix) {
          if (prefix === '') return { data: [{ name: '_uhp-sweep', id: null }], error: null };
          listed.push(prefix);
          return { data: [], error: null };
        },
        remove: async () => ({ error: null }),
      };
      const res = await sweepUhpStagedUploads(storage, { now: NOW });
      expect(listed).toEqual([]);
      expect(res.foldersScanned).toBe(0);
      expect(isSweepableUhpStagedPath('_uhp-sweep/cursor.json')).toBe(false);
    });

    it('does not let a persistently slow folder pin the cursor', async () => {
      const slow = uid(1);
      const targets = [uhp(uid(2), 2), uhp(uid(3), 3)];
      const f = fakeStorage([uhp(slow, 1), ...targets]);
      const storage: StagingSweepStorage = {
        list: (prefix, o) =>
          prefix === `${slow}/uhp` ? new Promise<never>(() => {}) : f.storage.list(prefix, o),
        remove: f.storage.remove,
      };
      let startOffset = 0;
      let runs = 0;
      while (targets.some((t) => f.store.has(t.path)) && runs < 4) {
        runs++;
        const res = await sweepUhpStagedUploads(storage, {
          now: NOW,
          maxFolders: 2,
          folderBudgetMs: 40,
          startOffset,
          deadline: Date.now() + 5000,
        });
        expect(res.capped).toBe(true);
        startOffset = res.nextOffset;
      }
      for (const t of targets) expect(f.store.has(t.path)).toBe(false);
      expect(runs).toBeLessThanOrEqual(3);
    });

    it('moves past a folder whose list is slower than the folder budget', async () => {
      const f = fakeStorage([uhp(uid(1), 1), uhp(uid(2), 2)]);
      const storage: StagingSweepStorage = {
        list: async (prefix, o) => {
          if (prefix === `${uid(1)}/uhp`) await new Promise((r) => setTimeout(r, 300));
          return f.storage.list(prefix, o);
        },
        remove: f.storage.remove,
      };
      const res = await sweepUhpStagedUploads(storage, {
        now: NOW,
        folderBudgetMs: 40,
        deadline: Date.now() + 5000,
      });
      expect(res.capped).toBe(true);
      expect(res.nextOffset).toBe(0);
      expect(f.store.has(uhp(uid(2), 2).path)).toBe(false);
    });
  });

  describe('remove outcomes', () => {
    it('counts a timed-out remove as indeterminate, not failed', async () => {
      const f = fakeStorage([uhp(uid(1), 1), uhp(uid(1), 2)]);
      const storage: StagingSweepStorage = {
        list: f.storage.list,
        remove: () => new Promise<never>(() => {}),
      };
      const res = await sweepUhpStagedUploads(storage, { now: NOW, deadline: Date.now() + 80 });
      expect(res.indeterminate).toBe(2);
      expect(res.failed).toBe(0);
      expect(res.deleted).toBe(0);
      expect(res.capped).toBe(true);
    });

    it('still counts a returned remove error as failed', async () => {
      const objs = [uhp(uid(1), 1), uhp(uid(1), 2)];
      const f = fakeStorage(objs);
      f.failRemoveFor.add(objs[0]?.path ?? '');
      const res = await sweepUhpStagedUploads(f.storage, { now: NOW });
      expect(res.failed).toBe(2);
      expect(res.indeterminate).toBe(0);
    });
  });
});
