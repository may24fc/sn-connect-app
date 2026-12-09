import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type StagingSweepStorage,
  sweepUhpStagedUploads,
} from '../../apps/web/src/lib/storage/uhp-staging-sweep';
import { serviceClient } from './local-supabase';

/**
 * Real storage check on the LOCAL stack. The root listing is narrowed to this test's own
 * uid folder, so the sweep can never touch any other fixture or developer data.
 */

const BUCKET = 'upload-staging';
const service = serviceClient();
const storage = service.storage.from(BUCKET);
const uid = randomUUID();
const uhpNames = [1, 2, 3].map((n) => `${randomUUID()}-u${n}.png`);
const uhpPaths = uhpNames.map((n) => `${uid}/uhp/${n}`);
const plainPath = `${uid}/${randomUUID()}-b.png`;
const PNG = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });

/** Real storage, except the root listing only ever returns this test's own folder. */
const scoped: StagingSweepStorage = {
  async list(prefix, options) {
    if (prefix !== '') return storage.list(prefix, options);
    if (options.offset > 0) return { data: [], error: null };
    const { data, error } = await storage.list('', { limit: 100, offset: 0, search: uid });
    return { data: (data ?? []).filter((e) => e.name === uid), error };
  },
  remove: (paths) => storage.remove(paths),
};

async function uhpNamesPresent(): Promise<string[]> {
  const { data, error } = await storage.list(`${uid}/uhp`, { limit: 100, offset: 0 });
  if (error) throw error;
  return (data ?? []).map((e) => e.name);
}

async function rootNamesPresent(): Promise<string[]> {
  const { data, error } = await storage.list(uid, { limit: 100, offset: 0 });
  if (error) throw error;
  return (data ?? []).map((e) => e.name);
}

describe('UHP staging sweep (local stack)', () => {
  beforeAll(async () => {
    for (const p of [...uhpPaths, plainPath]) {
      const { error } = await storage.upload(p, PNG, { contentType: 'image/png' });
      if (error) throw error;
    }
  });

  afterAll(async () => {
    await storage.remove([...uhpPaths, plainPath]);
  });

  it('deletes nothing at the real time', async () => {
    const res = await sweepUhpStagedUploads(scoped, { now: new Date(), pageSize: 2 });
    expect(res.failed).toBe(0);
    expect(res.deleted).toBe(0);
    expect((await uhpNamesPresent()).sort()).toEqual([...uhpNames].sort());
    expect(await rootNamesPresent()).toContain(plainPath.split('/')[1]);
  });

  it("deletes only this test's UHP objects 25h ahead, paged by 2", async () => {
    const res = await sweepUhpStagedUploads(scoped, {
      now: new Date(Date.now() + 25 * 3600_000),
      pageSize: 2,
    });
    expect(res.foldersScanned).toBe(1);
    expect(res.candidates).toBe(3);
    expect(res.deleted).toBe(3);
    expect(res.failed).toBe(0);
    const present = await uhpNamesPresent();
    for (const n of uhpNames) expect(present).not.toContain(n);
    expect(await rootNamesPresent()).toContain(plainPath.split('/')[1]);
  });
});
