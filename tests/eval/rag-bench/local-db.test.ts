import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmbedCacheMiss, cacheKey, createEmbedCache } from './embed-cache';
import {
  BenchTargetError,
  DRIVE_PREFIX,
  assertLocalTarget,
  connectLocal,
  driveFileIdFor,
  isCi,
} from './local-db';

// Criterion 3: the bench refuses any non-loopback URL and refuses in CI, with no network. Plus
// the embedding cache (the seeder's embed path) with fake backends in a temp dir.

function refusal(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof BenchTargetError) return error.reason;
    throw error;
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('isCi', () => {
  it('reads the CI variable the way CI providers set it', () => {
    expect(isCi({ CI: 'true' })).toBe(true);
    expect(isCi({ CI: '1' })).toBe(true);
    expect(isCi({})).toBe(false);
    expect(isCi({ CI: '' })).toBe(false);
    expect(isCi({ CI: '0' })).toBe(false);
    expect(isCi({ CI: 'false' })).toBe(false);
  });
});

describe('assertLocalTarget', () => {
  it.each([
    'http://127.0.0.1:54321',
    'http://localhost:54321',
    'http://[::1]:54321',
    'http://127.0.0.1',
    'https://localhost:8443/rest/v1',
  ])('accepts the loopback URL %s', (url) => {
    expect(refusal(() => assertLocalTarget(url, {}))).toBeNull();
  });

  it.each([
    'https://project-ref.supabase.co',
    'https://example.com',
    'http://192.168.1.20:54321',
    'http://10.0.0.5:54321',
    'http://0.0.0.0:54321',
    'http://127.0.0.1.example.com',
    'http://localhost.example.com',
    'http://notlocalhost:54321',
    'http://127.0.0.1@example.com',
    'http://localhost@remote.example/',
    'http://127.0.0.1@remote.example:54321/',
    'http://example.com/#@127.0.0.1',
  ])('refuses the non-loopback URL %s', (url) => {
    expect(refusal(() => assertLocalTarget(url, {}))).toBe('not_loopback');
  });

  it('refuses a URL that does not parse', () => {
    expect(refusal(() => assertLocalTarget('not a url', {}))).toBe('invalid_url');
    expect(refusal(() => assertLocalTarget('', {}))).toBe('invalid_url');
  });

  it('refuses in CI even for a loopback URL, before looking at the URL', () => {
    expect(refusal(() => assertLocalTarget('http://127.0.0.1:54321', { CI: 'true' }))).toBe('ci');
    expect(refusal(() => assertLocalTarget('https://example.com', { CI: '1' }))).toBe('ci');
  });

  it('carries a fixed message with no URL in it', () => {
    try {
      assertLocalTarget('https://secret-host.example.com/path?key=abc', {});
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-host');
      expect((error as Error).message).not.toContain('key=');
      expect((error as Error).name).toBe('BenchTargetError');
      return;
    }
    throw new Error('should have refused');
  });

  it('makes no network call', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    refusal(() => assertLocalTarget('https://example.com', {}));
    refusal(() => assertLocalTarget('http://127.0.0.1:54321', {}));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('connectLocal', () => {
  it('refuses in CI before loading any environment or touching the network', async () => {
    vi.stubEnv('CI', 'true');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(connectLocal('C:/does-not-exist')).rejects.toMatchObject({
      name: 'BenchTargetError',
      reason: 'ci',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('driveFileIdFor', () => {
  it('prefixes with ragbench- and the first 8 hex chars of the lock hash', () => {
    const hash = '6df0ed26b6dc9b36f1c8fe60fc63315c9911f70b362d7df96d28ed1f519610b2';
    expect(driveFileIdFor(hash, 'finance-review:2026-10-14')).toBe(
      'ragbench-6df0ed26-finance-review:2026-10-14'
    );
    expect(driveFileIdFor(hash, 'x').startsWith(DRIVE_PREFIX)).toBe(true);
  });

  it('changes with the lock hash, so a new corpus never mixes with an old seed', () => {
    expect(driveFileIdFor('aaaaaaaa11', 'k')).not.toBe(driveFileIdFor('bbbbbbbb11', 'k'));
  });
});

describe('embed cache', () => {
  const DIMS = 4;
  const dirs: Array<string> = [];
  const fresh = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rag-bench-cache-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const vectorFor = (text: string) => {
    const n = text.length;
    return [n, n + 1, n + 2, n + 3];
  };
  const backends = () => ({
    batch: vi.fn(async (texts: ReadonlyArray<string>) => ({
      embeddings: texts.map(vectorFor),
      totalTokens: texts.length * 3,
    })),
    query: vi.fn(async (text: string) => vectorFor(text)),
  });

  it('keys by model, dims and input', () => {
    expect(cacheKey('hello', 'm', 4)).toBe(cacheKey('hello', 'm', 4));
    expect(cacheKey('hello', 'm', 4)).not.toBe(cacheKey('hello', 'm', 8));
    expect(cacheKey('hello', 'm', 4)).not.toBe(cacheKey('hello', 'n', 4));
    expect(cacheKey('hello', 'm', 4)).not.toBe(cacheKey('hellp', 'm', 4));
    expect(cacheKey('hello', 'm', 4)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('sends only the missing inputs of a batch and serves repeats from the cache', async () => {
    const b = backends();
    const cache = createEmbedCache({ root: fresh(), offline: false, backends: b, dims: DIMS });
    const first = await cache.batch(['aa', 'bbb'], {});
    expect(first.embeddings).toEqual([vectorFor('aa'), vectorFor('bbb')]);
    expect(b.batch).toHaveBeenCalledTimes(1);
    const second = await cache.batch(['aa', 'bbb', 'cccc'], {});
    expect(b.batch).toHaveBeenCalledTimes(2);
    expect(b.batch.mock.calls[1]?.[0]).toEqual(['cccc']);
    expect(second.embeddings[2]).toEqual(vectorFor('cccc'));
    await cache.batch(['aa', 'cccc'], {});
    expect(b.batch).toHaveBeenCalledTimes(2);
    expect(cache.stats.sent).toBe(3);
    expect(cache.stats.requests).toBe(2);
    expect(cache.stats.hits).toBeGreaterThanOrEqual(4);
  });

  it('persists across instances (a rerun costs nothing)', async () => {
    const root = fresh();
    await createEmbedCache({ root, offline: false, backends: backends(), dims: DIMS }).batch(
      ['aa'],
      {}
    );
    const b2 = backends();
    const second = createEmbedCache({ root, offline: false, backends: b2, dims: DIMS });
    const out = await second.batch(['aa'], {});
    expect(out.embeddings[0]).toEqual(vectorFor('aa'));
    expect(b2.batch).not.toHaveBeenCalled();
    expect(second.get('aa')).toBeInstanceOf(Float32Array);
    expect(second.get('never-seen')).toBeNull();
  });

  it('shares vectors between queries and index batches', async () => {
    const b = backends();
    const cache = createEmbedCache({ root: fresh(), offline: false, backends: b, dims: DIMS });
    await cache.query('what', undefined);
    await cache.query('what', undefined);
    expect(b.query).toHaveBeenCalledTimes(1);
    await cache.batch(['what'], {});
    expect(b.batch).not.toHaveBeenCalled();
  });

  it('throws EmbedCacheMiss offline on any miss, without calling a backend', async () => {
    const b = backends();
    const cache = createEmbedCache({ root: fresh(), offline: true, backends: b, dims: DIMS });
    await expect(cache.batch(['aa'], {})).rejects.toBeInstanceOf(EmbedCacheMiss);
    await expect(cache.query('aa', undefined)).rejects.toBeInstanceOf(EmbedCacheMiss);
    expect(b.batch).not.toHaveBeenCalled();
    expect(b.query).not.toHaveBeenCalled();
  });

  it('serves hits offline', async () => {
    const root = fresh();
    await createEmbedCache({ root, offline: false, backends: backends(), dims: DIMS }).batch(
      ['aa'],
      {}
    );
    const offline = createEmbedCache({ root, offline: true, backends: backends(), dims: DIMS });
    await expect(offline.batch(['aa'], {})).resolves.toBeDefined();
  });

  it('rejects a backend vector of the wrong dimension and a short batch', async () => {
    const bad = {
      batch: vi.fn(async () => ({ embeddings: [[1, 2]], totalTokens: 1 })),
      query: vi.fn(async () => [1, 2]),
    };
    const cache = createEmbedCache({ root: fresh(), offline: false, backends: bad, dims: DIMS });
    await expect(cache.batch(['aa'], {})).rejects.toThrow();
    const short = {
      batch: vi.fn(async () => ({ embeddings: [], totalTokens: 0 })),
      query: bad.query,
    };
    const cache2 = createEmbedCache({
      root: fresh(),
      offline: false,
      backends: short,
      dims: DIMS,
    });
    await expect(cache2.batch(['aa'], {})).rejects.toThrow();
  });

  it('stores only hashed file names on disk, never input text', async () => {
    const root = fresh();
    const cache = createEmbedCache({ root, offline: false, backends: backends(), dims: DIMS });
    await cache.batch(['a private sentence'], {});
    const files = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{64}\.f32$/);
  });
});
