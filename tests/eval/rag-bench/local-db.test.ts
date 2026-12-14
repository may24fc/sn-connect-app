import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '../unified-rag/fake-supabase';
import { EmbedCacheMiss, cacheKey, createEmbedCache } from './embed-cache';
import {
  BENCH_MARKER,
  BenchTargetError,
  DRIVE_PREFIX,
  assertLocalTarget,
  assertLocalWriteClient,
  brandLocalClient,
  canonicalLocalOrigin,
  connectLocal,
  documentMarker,
  driveFileIdFor,
  foreignEligibleDocuments,
  foreignEligibleNotes,
  foreignEligibleSources,
  isBenchMarker,
  isCi,
  isCurrentMarker,
  localUserClient,
  noRedirectFetch,
  reset,
  seed,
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
  ])('refuses the non-loopback URL %s', (url) => {
    expect(refusal(() => assertLocalTarget(url, {}))).toBe('not_loopback');
  });

  it.each([
    'http://127.0.0.1@example.com',
    'http://localhost@remote.example/',
    'http://127.0.0.1@remote.example:54321/',
    'http://example.com/#@127.0.0.1',
  ])('refuses the userinfo or fragment trick %s as not canonical', (url) => {
    expect(refusal(() => assertLocalTarget(url, {}))).toBe('not_canonical');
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

describe('canonicalLocalOrigin (rule 3)', () => {
  it('returns the origin of an http(s) loopback URL, with or without a port', () => {
    expect(canonicalLocalOrigin('http://127.0.0.1:54321')).toBe('http://127.0.0.1:54321');
    expect(canonicalLocalOrigin('http://localhost')).toBe('http://localhost');
    expect(canonicalLocalOrigin('https://localhost:8443')).toBe('https://localhost:8443');
    expect(canonicalLocalOrigin('http://[::1]:54321')).toBe('http://[::1]:54321');
  });

  it('drops a path and returns only the origin', () => {
    expect(canonicalLocalOrigin('https://localhost:8443/rest/v1')).toBe('https://localhost:8443');
    expect(canonicalLocalOrigin('http://127.0.0.1:54321/')).toBe('http://127.0.0.1:54321');
  });

  it.each([
    'http://a@127.0.0.1',
    'http://user@localhost:54321',
    'http://127.0.0.1:54321?',
    'http://127.0.0.1:54321/?x=1',
    'http://127.0.0.1:54321#',
    'http://127.0.0.1:54321/#frag',
    'http://127.0.0.1:54321\\evil.example',
    'http://127.0.0.1\\.evil.example',
  ])('refuses %s as not_canonical', (url) => {
    expect(refusal(() => canonicalLocalOrigin(url))).toBe('not_canonical');
  });

  it.each(['http://192.168.1.2:54321', 'https://example.com', 'http://localhost.example.com'])(
    'refuses the host of %s as not_loopback',
    (url) => {
      expect(refusal(() => canonicalLocalOrigin(url))).toBe('not_loopback');
    }
  );

  it.each(['ftp://127.0.0.1', 'file:///etc', 'ws://localhost:1', 'nonsense', ''])(
    'refuses %j as invalid_url',
    (url) => {
      expect(refusal(() => canonicalLocalOrigin(url))).toBe('invalid_url');
    }
  );
});

describe('the branded write client (rule 3)', () => {
  const okFetch = (async () =>
    new Response('[]', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

  it('brandLocalClient issues a client that assertLocalWriteClient accepts', () => {
    const client = brandLocalClient('http://127.0.0.1:54321', 'service-key-plain', okFetch, {});
    expect(() => assertLocalWriteClient(client)).not.toThrow();
  });

  it('refuses a non-loopback or non-canonical URL and CI when branding', () => {
    expect(() => brandLocalClient('https://example.com', 'k', okFetch, {})).toThrow(
      BenchTargetError
    );
    expect(() => brandLocalClient('http://a@127.0.0.1', 'k', okFetch, {})).toThrow(
      BenchTargetError
    );
    expect(
      refusal(() => brandLocalClient('http://127.0.0.1:54321', 'k', okFetch, { CI: '1' }))
    ).toBe('ci');
  });

  it('refuses anything it did not issue, including a cast object', () => {
    const forged = { from: () => ({}) } as never;
    expect(refusal(() => assertLocalWriteClient(forged))).toBe('unbranded_client');
    expect(refusal(() => assertLocalWriteClient({}))).toBe('unbranded_client');
    expect(refusal(() => assertLocalWriteClient(null))).toBe('unbranded_client');
    expect(refusal(() => assertLocalWriteClient(fakeSupabase({ tables: {} }).client))).toBe(
      'unbranded_client'
    );
  });

  it('reset and seed reject an unbranded client before touching it', async () => {
    const fake = fakeSupabase({ tables: {} });
    await expect(reset(fake.client as never)).rejects.toMatchObject({ reason: 'unbranded_client' });
    await expect(reset({} as never)).rejects.toMatchObject({ reason: 'unbranded_client' });
    await expect(
      seed(
        {} as never,
        { notes: [], documents: [], facts: [] } as never,
        'a'.repeat(64),
        (async () => ({
          embeddings: [],
          totalTokens: 0,
        })) as never
      )
    ).rejects.toMatchObject({ reason: 'unbranded_client' });
    expect(fake.calls).toEqual([]);
  });

  it('noRedirectFetch passes redirect: error and the rest of the init through', async () => {
    const seen: Array<RequestInit | undefined> = [];
    const base = (async (_input: unknown, init?: RequestInit) => {
      seen.push(init);
      return new Response('{}');
    }) as unknown as typeof fetch;
    await noRedirectFetch(base)('http://127.0.0.1:54321/x', { method: 'POST', redirect: 'follow' });
    expect(seen[0]).toMatchObject({ method: 'POST', redirect: 'error' });
  });

  it('every request the client makes carries redirect: error', async () => {
    const inits: Array<RequestInit | undefined> = [];
    const spy = (async (_input: unknown, init?: RequestInit) => {
      inits.push(init);
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = brandLocalClient('http://127.0.0.1:54321', 'k', spy, {});
    await client.from('bsb_okf_sources').select('id');
    expect(inits.length).toBe(1);
    expect(inits[0]?.redirect).toBe('error');
  });
});

describe('bench markers (rule 3)', () => {
  const HASH = '6df0ed26b6dc9b36f1c8fe60fc63315c9911f70b362d7df96d28ed1f519610b2';

  it('accepts an exact marker, and only an exact one', () => {
    expect(BENCH_MARKER.test('ragbench-6df0ed26-ops-huddle:2026-05-11')).toBe(true);
    expect(isBenchMarker('ragbench-6df0ed26-k')).toBe(true);
    for (const bad of [
      'ragbench-6DF0ED26-k',
      'ragbench-6df0ed2-k',
      'ragbench-6df0ed26-',
      'ragbench-6df0ed26-K',
      'ragbench-6df0ed26-a b',
      'ragbench-6df0ed26-a\n',
      'ragbench-zzzzzzzz-k',
      ' ragbench-6df0ed26-k',
      'ragbench-',
      '',
    ]) {
      expect(isBenchMarker(bad), bad).toBe(false);
    }
    expect(isBenchMarker(42)).toBe(false);
    expect(isBenchMarker(null)).toBe(false);
    expect(isBenchMarker(undefined)).toBe(false);
  });

  it('isCurrentMarker requires the lock hash prefix and a non-empty key', () => {
    expect(isCurrentMarker(driveFileIdFor(HASH, 'k'), HASH)).toBe(true);
    expect(isCurrentMarker(driveFileIdFor('f'.repeat(64), 'k'), HASH)).toBe(false);
    expect(isCurrentMarker('ragbench-6df0ed26-', HASH)).toBe(false);
    expect(isCurrentMarker('ragbench-6DF0ED26-k', HASH)).toBe(false);
    expect(isCurrentMarker('ragbench-6df0ed26-a b', HASH)).toBe(false);
    expect(isCurrentMarker(7, HASH)).toBe(false);
  });

  it('documentMarker passes only the FULL marker through; the legacy short form is retired', () => {
    expect(documentMarker({ ragbench: 'ragbench-6df0ed26-doc:a' })).toBe('ragbench-6df0ed26-doc:a');
    // The legacy form (8-hex prefix plus a key) is no longer a bench marker at all.
    expect(documentMarker({ ragbench: '6df0ed26', key: 'doc:a' })).toBeNull();
    expect(documentMarker({ ragbench: '6df0ed26' })).toBeNull();
    expect(documentMarker({ ragbench: 'nonsense', key: 'doc:a' })).toBeNull();
    expect(documentMarker({ ragbench: '6DF0ED26', key: 'doc:a' })).toBeNull();
    expect(documentMarker({ ragbench: 'ragbench-6df0ed26-' })).toBeNull();
    expect(documentMarker({ ragbench: 'ragbench-6DF0ED26-doc:a' })).toBeNull();
    expect(documentMarker({ other: 'x' })).toBeNull();
    expect(documentMarker(null)).toBeNull();
    expect(documentMarker(undefined)).toBeNull();
    expect(documentMarker({ ragbench: 5, key: 'k' })).toBeNull();
  });

  it('seeds new documents with the full marker (static)', () => {
    const source = readFileSync(path.join(__dirname, 'local-db.ts'), 'utf8');
    expect(source).toMatch(/metadata: \{ ragbench: driveFileIdFor\(lockHash, doc\.key\)/);
  });
});

describe('reset deletes only validated rows, by id and exact marker (rule 3)', () => {
  const HASH = '6df0ed26b6dc9b36f1c8fe60fc63315c9911f70b362d7df96d28ed1f519610b2';
  const GOOD_NOTE = { id: 'n-1', drive_file_id: 'ragbench-6df0ed26-ok:1' };
  const GOOD_NOTE_2 = { id: 'n-2', drive_file_id: 'ragbench-0a0b0c0d-old:2' };
  const BAD_NOTE = { id: 'n-3', drive_file_id: 'ragbench-evil' };
  const BAD_NOTE_2 = { id: 'n-4', drive_file_id: 'ragbench-6df0ed26-UPPER' };

  interface Seen {
    method: string;
    url: URL;
  }
  const harness = (tables: Record<string, unknown>) => {
    const seen: Array<Seen> = [];
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      seen.push({ method, url });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      const table = url.pathname.split('/').pop() ?? '';
      return new Response(JSON.stringify(tables[table] ?? []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const client = brandLocalClient('http://127.0.0.1:54321', 'service-key-plain', fetchImpl, {});
    return { client, seen };
  };
  const deletes = (seen: Array<Seen>) => seen.filter((s) => s.method === 'DELETE');

  it('deletes notes by id AND the exact drive_file_id, and never an invalid marker', async () => {
    const { client, seen } = harness({
      bsb_okf_sources: [GOOD_NOTE, GOOD_NOTE_2, BAD_NOTE, BAD_NOTE_2],
    });
    const result = await reset(client);
    expect(result.notes).toBe(2);
    const calls = deletes(seen).filter((s) => s.url.pathname.endsWith('bsb_okf_sources'));
    expect(calls.length).toBe(1);
    const query = decodeURIComponent(calls[0]?.url.search ?? '');
    expect(query).toContain('id=in.(');
    expect(query).toContain('drive_file_id=in.(');
    expect(query).toContain('n-1');
    expect(query).toContain('ragbench-6df0ed26-ok:1');
    expect(query).toContain('ragbench-0a0b0c0d-old:2');
    expect(query).not.toContain('n-3');
    expect(query).not.toContain('n-4');
    expect(query).not.toContain('ragbench-evil');
  });

  it('deletes each valid document by id AND its exact FULL metadata ragbench marker', async () => {
    const { client, seen } = harness({
      knowledge_sources: [
        { id: 'd-1', metadata: { ragbench: 'ragbench-6df0ed26-doc:a' } },
        { id: 'd-2', metadata: { ragbench: 'ragbench-0a0b0c0d-doc:b' } },
        { id: 'd-3', metadata: { ragbench: 'not-a-marker', key: 'doc:c' } },
        { id: 'd-4', metadata: { ragbench: 'ragbench-6df0ed26-' } },
      ],
    });
    const result = await reset(client);
    expect(result.documents).toBe(2);
    const calls = deletes(seen).filter((s) => s.url.pathname.endsWith('knowledge_sources'));
    expect(calls.length).toBe(2);
    const queries = calls.map((c) => decodeURIComponent(c.url.search));
    for (const query of queries) {
      expect(query).toContain('id=eq.');
      expect(query).toContain('metadata->>ragbench=eq.ragbench-');
    }
    const joined = queries.join('\n');
    expect(joined).toContain('id=eq.d-1');
    expect(joined).toContain('metadata->>ragbench=eq.ragbench-6df0ed26-doc:a');
    expect(joined).toContain('metadata->>ragbench=eq.ragbench-0a0b0c0d-doc:b');
    expect(joined).not.toContain('d-3');
    expect(joined).not.toContain('d-4');
  });

  it('a legacy-marker document is NOT deleted: the retired form is not a bench marker', async () => {
    const { client, seen } = harness({
      knowledge_sources: [{ id: 'old', metadata: { ragbench: '6df0ed26', key: 'doc:b' } }],
    });
    expect(await reset(client)).toEqual({ notes: 0, documents: 0 });
    expect(deletes(seen)).toEqual([]);
  });

  it('never deletes knowledge_embeddings explicitly: the foreign key cascade does that', async () => {
    const { client, seen } = harness({
      bsb_okf_sources: [GOOD_NOTE],
      knowledge_sources: [{ id: 'd-1', metadata: { ragbench: 'ragbench-6df0ed26-doc:a' } }],
    });
    await reset(client);
    const tablesDeleted = deletes(seen).map((s) => s.url.pathname.split('/').pop());
    expect(tablesDeleted.sort()).toEqual(['bsb_okf_sources', 'knowledge_sources']);
    expect(tablesDeleted).not.toContain('knowledge_embeddings');
  });

  it('returns the deleted counts, zero when nothing matches, and deletes nothing then', async () => {
    const { client, seen } = harness({ bsb_okf_sources: [BAD_NOTE], knowledge_sources: [] });
    expect(await reset(client)).toEqual({ notes: 0, documents: 0 });
    expect(deletes(seen)).toEqual([]);
  });

  it('a failing delete is a fixed-text error with no row detail', async () => {
    const failing = (async (_input: unknown, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        return new Response(JSON.stringify({ message: 'ROW_DETAIL_MARKER' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([GOOD_NOTE]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const client = brandLocalClient('http://127.0.0.1:54321', 'k', failing, {});
    const error = await reset(client).then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(error?.message).toBe('local database delete failed');
    expect(error?.message).not.toContain('ROW_DETAIL_MARKER');
    void HASH;
  });
});

describe('foreign source guards count ANY state (round 2, rule B1)', () => {
  const HASH = '6df0ed26b6dc9b36f1c8fe60fc63315c9911f70b362d7df96d28ed1f519610b2';
  const OLD = 'ragbench-0a0b0c0d-k';

  // The real SDK against a fake fetch: filters are not applied (the guards filter client-side),
  // but every request is recorded so a state filter the guard sends can be seen.
  const served = (tables: Record<string, Array<Record<string, unknown>>>) => {
    const requests: Array<URL> = [];
    const fetchImpl = (async (input: unknown) => {
      const url = new URL(String(input));
      requests.push(url);
      const table = url.pathname.split('/').pop() ?? '';
      return new Response(JSON.stringify(tables[table] ?? []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return { client: brandLocalClient('http://127.0.0.1:54321', 'k', fetchImpl, {}), requests };
  };
  const note = (id: string, drive: string | null, over: Record<string, unknown> = {}) => ({
    id,
    drive_file_id: drive,
    source_modified_at: '2026-05-01T00:00:00Z',
    content_revision: 1,
    ...over,
  });

  it('notes: any approved note without a current marker is foreign, in ANY index state', async () => {
    const { client, requests } = served({
      bsb_okf_sources: [
        note('n1', driveFileIdFor(HASH, 'ours')),
        note('n2', OLD),
        note('n3', 'real-drive-file-id'),
        note('n4', 'ragbench-evil'),
        note('n5', null),
      ],
      // n2 ready, n3 not ready, n4 stale, n1/n5 no row at all: none of it changes the count.
      bsb_note_index_state: [
        { source_id: 'n2', status: 'ready', indexed_revision: 1 },
        { source_id: 'n3', status: 'pending', indexed_revision: 1 },
        { source_id: 'n4', status: 'ready', indexed_revision: 0 },
      ],
    });
    expect(await foreignEligibleNotes(client, HASH)).toBe(4);
    // The guard never reads index state at all.
    expect(requests.some((u) => u.pathname.endsWith('bsb_note_index_state'))).toBe(false);
  });

  it('notes: a foreign note with NO index row, an unready one and a revoked one all count', async () => {
    for (const row of [
      note('x', 'real-drive-file-id'),
      note('x', 'real-drive-file-id', { revoked_at: '2026-06-01T00:00:00Z' }),
    ]) {
      const { client } = served({
        bsb_okf_sources: [row],
        bsb_note_index_state: [],
      });
      expect(await foreignEligibleNotes(client, HASH)).toBe(1);
    }
    const { client } = served({
      bsb_okf_sources: [note('y', 'real', { revoked_at: '2026-06-01T00:00:00Z' })],
      bsb_note_index_state: [{ source_id: 'y', status: 'failed', indexed_revision: 1 }],
    });
    expect(await foreignEligibleNotes(client, HASH)).toBe(1);
  });

  it('notes: the request filters on approval only, never on revocation or index state', async () => {
    const { client, requests } = served({ bsb_okf_sources: [] });
    await foreignEligibleNotes(client, HASH);
    const query = decodeURIComponent(requests[0]?.search ?? '');
    expect(query).toContain('decision=eq.approved');
    expect(query).not.toContain('revoked_at');
    expect(query).not.toContain('status');
  });

  it('notes: our own current-marker notes are never foreign', async () => {
    const { client } = served({
      bsb_okf_sources: [
        note('a', driveFileIdFor(HASH, 'one')),
        note('b', driveFileIdFor(HASH, 'two')),
      ],
    });
    expect(await foreignEligibleNotes(client, HASH)).toBe(0);
  });

  it('documents: an active document without a current marker is foreign in ANY processing state, zero embeddings or not', async () => {
    const { client, requests } = served({
      knowledge_sources: [
        { id: 'ours', metadata: { ragbench: driveFileIdFor(HASH, 'doc:a') } },
        { id: 'legacy-other', metadata: { ragbench: '0a0b0c0d', key: 'doc:b' } },
        { id: 'old-hash-full', metadata: { ragbench: OLD } },
        { id: 'real', metadata: {} },
        { id: 'real-empty', metadata: null },
        { id: 'pending', metadata: { processing_status: 'pending' } },
        { id: 'forged', metadata: { ragbench: 'ragbench-evil' } },
      ],
      // No embeddings anywhere: the count must not depend on them.
      knowledge_embeddings: [],
    });
    expect(await foreignEligibleDocuments(client, HASH)).toBe(6);
    expect(requests.some((u) => u.pathname.endsWith('knowledge_embeddings'))).toBe(false);
  });

  it('documents: the request filters on is_active only, never on processing status or embeddings', async () => {
    const { client, requests } = served({ knowledge_sources: [] });
    await foreignEligibleDocuments(client, HASH);
    const query = decodeURIComponent(requests[0]?.search ?? '');
    expect(query).toContain('is_active=eq.true');
    expect(query).not.toContain('status');
  });

  it('a legacy document marker, even at the CURRENT lock hash, is foreign (the form is retired)', async () => {
    const { client } = served({
      knowledge_sources: [
        { id: 'old-ours', metadata: { ragbench: HASH.slice(0, 8), key: 'doc:a' } },
      ],
    });
    expect(await foreignEligibleDocuments(client, HASH)).toBe(1);
  });

  it('foreignEligibleSources returns both counts', async () => {
    expect(await foreignEligibleSources(served({}).client, HASH)).toEqual({
      notes: 0,
      documents: 0,
    });
    const { client } = served({
      bsb_okf_sources: [note('n3', 'real-drive-file-id')],
      knowledge_sources: [{ id: 'real', metadata: {} }],
    });
    expect(await foreignEligibleSources(client, HASH)).toEqual({ notes: 1, documents: 1 });
  });
});

describe('localUserClient (round 2, rule S6)', () => {
  it('uses the canonical loopback origin and refuses redirects, on every request', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const spy = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = localUserClient('http://127.0.0.1:54321/', 'anon-key', spy, {});
    await client.from('bsb_okf_sources').select('id');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.startsWith('http://127.0.0.1:54321/rest/v1/')).toBe(true);
    expect(seen[0]?.init?.redirect).toBe('error');
  });

  it('refuses a non-loopback or non-canonical URL, and CI, before creating a client', () => {
    const spy = (async () => new Response('[]')) as unknown as typeof fetch;
    expect(() => localUserClient('https://example.com', 'k', spy, {})).toThrow(BenchTargetError);
    expect(() => localUserClient('http://a@127.0.0.1', 'k', spy, {})).toThrow(BenchTargetError);
    expect(refusal(() => localUserClient('http://127.0.0.1:54321', 'k', spy, { CI: '1' }))).toBe(
      'ci'
    );
  });

  it('connectLocal signs in through the RLS helper, then moves the session onto the guarded client (static)', () => {
    const source = readFileSync(path.join(__dirname, 'local-db.ts'), 'utf8');
    const start = source.indexOf('signIn: async (role)');
    const body = source.slice(start, source.indexOf('\n    },', start));
    expect(start).toBeGreaterThan(-1);
    // The target is validated first, then: helper sign-in, session read, guarded client, setSession.
    const order = [
      'rls.signInAs(role)',
      'auth.getSession()',
      'localUserClient(env.url, env.anonKey)',
      'auth.setSession(',
    ].map((needle) => body.indexOf(needle));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(source.indexOf('assertLocalTarget(env.url)')).toBeLessThan(start);
    // The returned client is the guarded one, with the user id the helper reported (checked).
    expect(body).toMatch(/set\.user\.id !== signed\.userId/);
    expect(body).toMatch(/return \{ client, userId: signed\.userId \}/);
    expect(body).not.toMatch(/return \{ client: signed\.client/);
  });

  it('the accepted follow-up is documented, and sign-in never logs (static)', () => {
    const source = readFileSync(path.join(__dirname, 'local-db.ts'), 'utf8');
    const start = source.indexOf('signIn: async (role)');
    const body = source.slice(start, source.indexOf('\n    },', start));
    expect(source).toMatch(/ACCEPTED FOLLOW-UP/);
    expect(body).not.toMatch(/console\./);
    // The doc comment above signIn says tokens are never logged.
    expect(source.slice(source.lastIndexOf('/**', start), start)).toMatch(/never logged/);
  });
});
