import type OpenAI from 'openai';
import { createOpenAIClient } from './openai-client';
import { AI_MODELS } from './models';

/**
 * Configuration for the embedding generation service.
 */
export interface EmbeddingConfig {
  /** OpenAI API key. Falls back to OPENAI_API_KEY env var. */
  apiKey?: string;
  /** Model to use for generating embeddings. Defaults to `AI_MODELS.embedding`. */
  model?: string;
  /** Embedding vector dimension. Defaults to 1536. */
  dimensions?: number;
  /** Maximum number of retries on transient failures. Defaults to 3. */
  maxRetries?: number;
  /** Base delay in ms between retries (exponential backoff). Defaults to 1000. */
  retryBaseDelayMs?: number;
  /** Cancels the request and any retry wait. An aborted call rejects and is not retried. */
  signal?: AbortSignal;
  /**
   * Retries inside the OpenAI SDK itself (its own backoff). Unset keeps the SDK default; 0 with
   * `maxRetries: 0` sends exactly one request (multi-turn PR4 r1 S1: note-derived queries).
   */
  sdkMaxRetries?: number;
}

type ResolvedEmbeddingConfig = Required<Omit<EmbeddingConfig, 'signal' | 'sdkMaxRetries'>> & {
  signal?: AbortSignal | undefined;
  sdkMaxRetries?: number | undefined;
};

/**
 * Result of generating an embedding for a single text input.
 */
export interface EmbeddingResult {
  /** The original text that was embedded. */
  text: string;
  /** The generated embedding vector as an array of numbers. */
  embedding: number[];
  /** Token count of the input text (approximate). */
  tokenCount: number;
}

/**
 * Result of a batch embedding operation.
 */
export interface BatchEmbeddingResult {
  /** Individual embedding results in the same order as the input texts. */
  results: EmbeddingResult[];
  /** Total tokens used across all inputs. */
  totalTokens: number;
  /** Number of texts that were successfully embedded. */
  successCount: number;
  /** Number of texts that failed to embed. */
  failureCount: number;
  /** Error details for any failed embeddings, keyed by index. */
  errors: Record<number, string>;
}

const DEFAULT_CONFIG: Required<Omit<EmbeddingConfig, 'signal' | 'sdkMaxRetries'>> = {
  apiKey: '',
  model: AI_MODELS.embedding,
  dimensions: 1536,
  maxRetries: 3,
  retryBaseDelayMs: 1000,
};

/**
 * Generates an embedding vector from text using the OpenAI embeddings API.
 *
 * @param client - OpenAI SDK client instance
 * @param text - The text to generate an embedding for
 * @param config - Embedding configuration
 * @returns A normalized embedding vector
 */
async function generateEmbeddingVector(
  client: OpenAI,
  text: string,
  config: ResolvedEmbeddingConfig
): Promise<number[]> {
  const response = await client.embeddings.create(
    {
      model: config.model,
      input: text,
      dimensions: config.dimensions,
    },
    config.signal ? { signal: config.signal } : undefined
  );

  const embedding = response.data[0]?.embedding;
  if (!embedding) {
    throw new Error('No embedding returned from OpenAI API');
  }

  return embedding;
}

/**
 * Estimates token count for a text string.
 * Uses a rough heuristic of ~4 characters per token for English text.
 *
 * @param text - The text to estimate tokens for
 * @returns Approximate token count
 */
export function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Delays execution for a specified duration.
 *
 * @param ms - Milliseconds to wait
 */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Executes a function with exponential backoff retry logic.
 *
 * @param fn - The async function to retry
 * @param maxRetries - Maximum number of retry attempts
 * @param baseDelayMs - Base delay in milliseconds (doubles each retry)
 * @returns The result of the function
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number,
  baseDelayMs: number,
  signal?: AbortSignal
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new Error('aborted');
    try {
      return await fn();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      // A closed gate is final: the text may no longer be sent at all.
      if (error instanceof EmbedGateClosedError) throw error;
      // A cancelled call is not retried.
      if (signal?.aborted) throw new Error('aborted');

      if (attempt < maxRetries) {
        const delayMs = baseDelayMs * Math.pow(2, attempt);
        await delay(delayMs, signal);
      }
    }
  }

  throw lastError;
}

/**
 * Creates an OpenAI client instance with the provided or environment API key.
 *
 * @param apiKey - Optional API key override
 * @param baseURL - Optional endpoint; without it the SDK reads OPENAI_BASE_URL from the env
 * @returns Configured OpenAI client
 */
function createClient(apiKey?: string, baseURL?: string, maxRetries?: number): OpenAI {
  return createOpenAIClient({
    apiKey: apiKey || process.env['OPENAI_API_KEY'],
    ...(baseURL ? { baseURL } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
  });
}

/**
 * Generates an embedding for a single text input.
 *
 * @param text - The text to generate an embedding for
 * @param config - Optional embedding configuration
 * @returns The embedding result containing the vector and metadata
 *
 * @example
 * ```typescript
 * const result = await generateEmbedding("What is the company leave policy?");
 * console.log(result.embedding.length); // 1536
 * ```
 */
export async function generateEmbedding(
  text: string,
  config?: EmbeddingConfig
): Promise<EmbeddingResult> {
  const mergedConfig: ResolvedEmbeddingConfig = {
    ...DEFAULT_CONFIG,
    ...config,
  };
  const client = createClient(mergedConfig.apiKey, undefined, mergedConfig.sdkMaxRetries);

  const embedding = await withRetry(
    () => generateEmbeddingVector(client, text, mergedConfig),
    mergedConfig.maxRetries,
    mergedConfig.retryBaseDelayMs,
    mergedConfig.signal
  );

  return {
    text,
    embedding,
    tokenCount: estimateTokenCount(text),
  };
}

/**
 * Generates embeddings for multiple text inputs in batch.
 *
 * Processes texts sequentially to respect API rate limits. Each text is
 * retried independently on failure, so partial success is possible.
 *
 * @param texts - Array of texts to generate embeddings for
 * @param config - Optional embedding configuration
 * @returns Batch result with individual embeddings and aggregate metadata
 *
 * @example
 * ```typescript
 * const result = await generateBatchEmbeddings([
 *   "Leave policy overview",
 *   "Performance review process",
 *   "Employee benefits guide",
 * ]);
 * console.log(result.successCount); // 3
 * ```
 */
export async function generateBatchEmbeddings(
  texts: string[],
  config?: EmbeddingConfig
): Promise<BatchEmbeddingResult> {
  const mergedConfig: ResolvedEmbeddingConfig = {
    ...DEFAULT_CONFIG,
    ...config,
  };
  const client = createClient(mergedConfig.apiKey);

  const results: EmbeddingResult[] = [];
  const errors: Record<number, string> = {};
  let totalTokens = 0;
  let successCount = 0;
  let failureCount = 0;

  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    if (text === undefined) {
      continue;
    }

    try {
      const embedding = await withRetry(
        () => generateEmbeddingVector(client, text, mergedConfig),
        mergedConfig.maxRetries,
        mergedConfig.retryBaseDelayMs
      );

      const tokenCount = estimateTokenCount(text);
      totalTokens += tokenCount;
      successCount++;

      results.push({
        text,
        embedding,
        tokenCount,
      });
    } catch (error) {
      failureCount++;
      errors[i] = error instanceof Error ? error.message : String(error);

      results.push({
        text,
        embedding: [],
        tokenCount: 0,
      });
    }
  }

  return {
    results,
    totalTokens,
    successCount,
    failureCount,
    errors,
  };
}

/** Inputs per embeddings request in `embedTexts` (OpenAI accepts up to 2048 per request). */
export const EMBED_BATCH_SIZE = 96;
/** Per-request timeout for `embedTexts`, in ms. */
export const EMBED_REQUEST_TIMEOUT_MS = 30_000;

export interface EmbedTextsOptions {
  apiKey?: string;
  /**
   * Endpoint to send to. Without it the SDK falls back to OPENAI_BASE_URL from the process env.
   * The backfill pins it so an inherited shell variable cannot redirect note text.
   */
  baseURL?: string;
  model?: string;
  dimensions?: number;
  /** Inputs per request. Defaults to EMBED_BATCH_SIZE. */
  batchSize?: number;
  /** Per-request timeout in ms. Defaults to EMBED_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Retries per batch on failure (backoff as in `generateEmbedding`). Defaults to 2. */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  /** Cancels the current request and any retry wait; an aborted call rejects. */
  signal?: AbortSignal;
  /**
   * Checked immediately before every request, retries included; the request starts in the same
   * step the gate resolves true (no await in between). False rejects the whole call with
   * `EmbedGateClosedError`, which is never retried. The indexer uses it to re-check that a note
   * is still eligible at the exact revision whose text is about to be sent.
   */
  gate?: () => Promise<boolean>;
}

/** The `gate` said no: nothing more was sent. */
export class EmbedGateClosedError extends Error {
  constructor() {
    super('embedding gate closed');
    this.name = 'EmbedGateClosedError';
  }
}

export interface EmbedTextsResult {
  /** One vector per input, in input order. */
  embeddings: number[][];
  /** Tokens billed, as reported by the API. */
  totalTokens: number;
  /** Requests sent, retries included. */
  requests: number;
}

/**
 * Embeds many texts with array input: one request per `batchSize` inputs, each bounded by
 * `timeoutMs` and retried as a whole on failure. All or nothing: any batch that still fails
 * rejects the call, so a caller never stores a partial set. Vectors are matched to inputs by the
 * API's `index`, not by response order. `generateEmbedding` stays the one-text helper.
 * An empty input returns at once, before a client is constructed.
 */
export async function embedTexts(
  texts: ReadonlyArray<string>,
  options: EmbedTextsOptions = {}
): Promise<EmbedTextsResult> {
  if (texts.length === 0) return { embeddings: [], totalTokens: 0, requests: 0 };
  const batchSize = Math.max(1, Math.min(options.batchSize ?? EMBED_BATCH_SIZE, 2048));
  const timeoutMs = options.timeoutMs ?? EMBED_REQUEST_TIMEOUT_MS;
  const model = options.model ?? DEFAULT_CONFIG.model;
  const dimensions = options.dimensions ?? DEFAULT_CONFIG.dimensions;
  const client = createClient(options.apiKey, options.baseURL);
  const embeddings: number[][] = [];
  let totalTokens = 0;
  let requests = 0;

  for (let offset = 0; offset < texts.length; offset += batchSize) {
    const batch = texts.slice(offset, offset + batchSize);
    const vectors = await withRetry(
      async () => {
        if (options.gate && !(await options.gate().catch(() => false))) {
          throw new EmbedGateClosedError();
        }
        // No await between the gate's verdict and the request.
        requests += 1;
        const response = await client.embeddings.create(
          { model, input: [...batch], dimensions },
          {
            timeout: timeoutMs,
            // Retries are counted here, not inside the SDK.
            maxRetries: 0,
            ...(options.signal ? { signal: options.signal } : {}),
          }
        );
        const ordered: number[][] = new Array(batch.length);
        for (const item of response.data) ordered[item.index] = item.embedding;
        for (let i = 0; i < batch.length; i++) {
          if (!ordered[i] || ordered[i]?.length !== dimensions) {
            throw new Error('Embeddings response is missing a vector');
          }
        }
        totalTokens += response.usage?.prompt_tokens ?? 0;
        return ordered;
      },
      options.maxRetries ?? 2,
      options.retryBaseDelayMs ?? DEFAULT_CONFIG.retryBaseDelayMs,
      options.signal
    );
    embeddings.push(...vectors);
  }

  return { embeddings, totalTokens, requests };
}

/**
 * Computes the cosine similarity between two embedding vectors.
 *
 * @param a - First embedding vector
 * @param b - Second embedding vector
 * @returns Cosine similarity score between -1 and 1
 * @throws Error if vectors have different dimensions
 *
 * @example
 * ```typescript
 * const similarity = cosineSimilarity(embedding1, embedding2);
 * console.log(similarity); // 0.85
 * ```
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimensions must match: ${a.length} !== ${b.length}`);
  }

  let dotProduct = 0;
  let magnitudeA = 0;
  let magnitudeB = 0;

  for (let i = 0; i < a.length; i++) {
    const valA = a[i] ?? 0;
    const valB = b[i] ?? 0;
    dotProduct += valA * valB;
    magnitudeA += valA * valA;
    magnitudeB += valB * valB;
  }

  const magnitude = Math.sqrt(magnitudeA) * Math.sqrt(magnitudeB);
  if (magnitude === 0) {
    return 0;
  }

  return dotProduct / magnitude;
}
