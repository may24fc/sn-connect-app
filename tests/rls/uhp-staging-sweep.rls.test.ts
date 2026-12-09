import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweepUhpStagedUploads } from '../../apps/web/src/lib/storage/uhp-staging-sweep';
import { serviceClient } from './local-supabase';

/** Real storage check on the LOCAL stack: the sweep deletes only UHP-scoped, aged objects. */

const BUCKET = 'upload-staging';
const service = serviceClient();
const storage = service.storage.from(BUCKET);
const uid = randomUUID();
const uhpPath = `${uid}/uhp/${randomUUID()}-a.png`;
const plainPath = `${uid}/${randomUUID()}-b.png`;
const PNG = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });

async function exists(path: string): Promise<boolean> {
  const { data, error } = await storage.download(path);
  return !error && data !== null;
}

describe('UHP staging sweep (local stack)', () => {
  beforeAll(async () => {
    for (const p of [uhpPath, plainPath]) {
      const { error } = await storage.upload(p, PNG, { contentType: 'image/png' });
      if (error) throw error;
    }
  });

  afterAll(async () => {
    await storage.remove([uhpPath, plainPath]);
  });

  it('deletes nothing at the real time', async () => {
    const res = await sweepUhpStagedUploads(storage, { now: new Date() });
    expect(res.failed).toBe(0);
    expect(await exists(uhpPath)).toBe(true);
    expect(await exists(plainPath)).toBe(true);
  });

  it('deletes only the UHP object 25h ahead', async () => {
    const res = await sweepUhpStagedUploads(storage, {
      now: new Date(Date.now() + 25 * 3600_000),
    });
    expect(res.deleted).toBeGreaterThanOrEqual(1);
    expect(res.failed).toBe(0);
    expect(await exists(uhpPath)).toBe(false);
    expect(await exists(plainPath)).toBe(true);
  });
});
