import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { EmbedBatchFn } from '@/lib/ai/rag/bsb-index';
import type { EmbedFn } from '@/lib/ai/rag/turn';
import { AI_MODELS, EmbedGateClosedError } from '@hr-portal/ai';

/**
 * A file cache of embeddings (plan "embed-cache.ts"), under scratch/ (gitignored), keyed by
 * `sha256(model + dims + input)`. The corpus is fixed, so after the first seed every index batch
 * and every repeated query is free. `--offline` turns any miss into an error instead of a request.
 *
 * Vectors are stored as Float32 (the database column is float4), one small file per key. Nothing
 * here logs or returns input text.
 */

export const EMBED_CACHE_DIR = 'scratch/eval/rag-bench/embeddings';
export const EMBED_DIMS = 1536;

export class EmbedCacheMiss extends Error {
  constructor() {
    super('embedding cache miss in --offline mode');
    this.name = 'EmbedCacheMiss';
  }
}

/** A call whose deadline fired returned late: its result is dropped, nothing is committed. */
export class EmbedAbandoned extends Error {
  constructor() {
    super('embedding call abandoned after its deadline');
    this.name = 'EmbedAbandoned';
  }
}

export function cacheKey(input: string, model: string = AI_MODELS.embedding, dims = EMBED_DIMS) {
  return createHash('sha256').update(`${model}\n${dims}\n${input}`, 'utf8').digest('hex');
}

/** The real backends, injectable for tests. */
export interface EmbedBackends {
  /** Many inputs per request (`embedTexts`); must honour `gate` before every request. */
  batch: (
    texts: ReadonlyArray<string>,
    options: { signal?: AbortSignal; gate?: () => Promise<boolean> }
  ) => Promise<{ embeddings: Array<Array<number>>; totalTokens: number }>;
  /** One query (`openAiEmbed`). */
  query: EmbedFn;
}

export interface EmbedCacheStats {
  hits: number;
  misses: number;
  /** Inputs sent to the provider (index and query). */
  sent: number;
  /** Batch requests and query requests sent. */
  requests: number;
  /** Tokens billed for index batches, as reported. */
  indexTokens: number;
}

export interface EmbedCache {
  /** The cached vector for an input, or null. */
  get(input: string): Float32Array | null;
  /** Index batches for `indexBsbSource` and the document seeder. */
  batch: EmbedBatchFn;
  /** Queries for `runRagTurn`. */
  query: EmbedFn;
  stats: EmbedCacheStats;
}

export interface EmbedCacheOptions {
  root: string;
  offline: boolean;
  backends: EmbedBackends;
  model?: string;
  dims?: number;
}

function fileFor(dir: string, key: string): string {
  return path.join(dir, key.slice(0, 2), `${key}.f32`);
}

export function createEmbedCache(options: EmbedCacheOptions): EmbedCache {
  const dir = path.resolve(options.root, EMBED_CACHE_DIR);
  const model = options.model ?? AI_MODELS.embedding;
  const dims = options.dims ?? EMBED_DIMS;
  const memory = new Map<string, Float32Array>();
  const stats: EmbedCacheStats = { hits: 0, misses: 0, sent: 0, requests: 0, indexTokens: 0 };

  const read = (key: string): Float32Array | null => {
    const hit = memory.get(key);
    if (hit) return hit;
    const file = fileFor(dir, key);
    if (!existsSync(file)) return null;
    const buffer = readFileSync(file);
    if (buffer.byteLength !== dims * 4) return null;
    const vector = new Float32Array(buffer.buffer, buffer.byteOffset, dims).slice();
    memory.set(key, vector);
    return vector;
  };

  const write = (key: string, vector: ReadonlyArray<number>) => {
    if (vector.length !== dims) throw new Error('embedding has the wrong dimension');
    const array = Float32Array.from(vector);
    const file = fileFor(dir, key);
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, Buffer.from(array.buffer));
    renameSync(temp, file);
    memory.set(key, array);
    return array;
  };

  const get = (input: string) => read(cacheKey(input, model, dims));

  const batch: EmbedBatchFn = async (texts, { signal, gate }) => {
    const keys = texts.map((text) => cacheKey(text, model, dims));
    const found = keys.map(read);
    const missing = found.flatMap((vector, i) => (vector ? [] : [i]));
    let totalTokens = 0;
    if (missing.length > 0) {
      if (options.offline) {
        stats.hits += texts.length - missing.length;
        stats.misses += missing.length;
        throw new EmbedCacheMiss();
      }
      const result = await options.backends.batch(
        missing.map((i) => texts[i] as string),
        { ...(signal ? { signal } : {}), ...(gate ? { gate } : {}) }
      );
      // An abandoned attempt (its deadline fired) commits nothing: no vectors, no counters.
      if (signal?.aborted) throw new EmbedAbandoned();
      stats.hits += texts.length - missing.length;
      stats.misses += missing.length;
      stats.sent += missing.length;
      stats.requests += 1;
      stats.indexTokens += result.totalTokens;
      totalTokens = result.totalTokens;
      missing.forEach((i, j) => {
        const vector = result.embeddings[j];
        if (!vector) throw new Error('embedding batch came back short');
        found[i] = write(keys[i] as string, vector);
      });
    } else if (gate && !(await gate().catch(() => false))) {
      // Nothing leaves, but a closed gate still means the note changed: report it the same way.
      throw new EmbedGateClosedError();
    } else {
      stats.hits += texts.length;
    }
    return { embeddings: found.map((vector) => Array.from(vector as Float32Array)), totalTokens };
  };

  const query: EmbedFn = async (text, signal, embedOptions) => {
    const key = cacheKey(text, model, dims);
    const hit = read(key);
    if (hit) {
      stats.hits += 1;
      return Array.from(hit);
    }
    if (options.offline) {
      stats.misses += 1;
      throw new EmbedCacheMiss();
    }
    const vector = await options.backends.query(text, signal, embedOptions);
    // An abandoned attempt (its deadline fired) commits nothing: no vector, no counters.
    if (signal?.aborted) throw new EmbedAbandoned();
    stats.misses += 1;
    stats.sent += 1;
    stats.requests += 1;
    return Array.from(write(key, vector));
  };

  return { get, batch, query, stats };
}
