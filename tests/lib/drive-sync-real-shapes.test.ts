// @vitest-environment node
import { type Server, createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Real shapes: the GaxiosError the installed googleapis actually throws, and a near-limit Doc
 * through the real `embedTexts` batching against a stub embeddings endpoint (no network).
 */

vi.mock('@/lib/audit', () => ({ insertAuditRow: vi.fn(async () => true) }));

const { classifyGoogleError, syncDocument, MAX_DOC_CHARS } = await import('@/lib/drive-sync/sync');
const { embedTexts } = await import('@hr-portal/ai');

/** The gaxios build googleapis-common resolves (not whatever version happens to be hoisted). */
function loadGaxiosError(): new (
  message: string,
  config: Record<string, unknown>,
  response: Record<string, unknown>
) => Error {
  const fromWeb = createRequire(path.resolve('apps/web/package.json'));
  const fromGoogleapis = createRequire(fromWeb.resolve('googleapis'));
  const fromCommon = createRequire(fromGoogleapis.resolve('googleapis-common'));
  return fromCommon(fromCommon.resolve('gaxios')).GaxiosError;
}

function driveApiError(status: number, reason: string): Error {
  const GaxiosError = loadGaxiosError();
  const body = { error: { code: status, message: 'Fictional failure', errors: [{ reason }] } };
  return new GaxiosError(
    'Fictional failure',
    { url: 'https://www.googleapis.com/drive/v3/files/x', responseType: 'json' },
    {
      status,
      statusText: 'x',
      headers: new Headers(),
      config: {},
      data: body,
      bodyUsed: true,
    }
  );
}

describe('classifier with the real GaxiosError', () => {
  it.each([
    [403, 'userRateLimitExceeded', 'google_unavailable', true],
    [403, 'rateLimitExceeded', 'google_unavailable', true],
    [403, 'insufficientPermissions', 'google_access_revoked', false],
    [404, 'notFound', 'google_access_revoked', false],
    [403, 'cannotExportFile', 'google_forbidden', false],
    [500, 'backendError', 'google_unavailable', true],
  ] as const)('%i %s -> %s', (status, reason, code, retriable) => {
    const error = driveApiError(status, reason);
    const classified = classifyGoogleError(error);
    expect({ code: classified.code, retriable: classified.retriable }).toEqual({ code, retriable });
  });
});

describe('near-limit Doc through the real embedding batches', () => {
  let server: Server;
  let requests = 0;
  const savedBase = process.env.OPENAI_BASE_URL;
  const savedKey = process.env.OPENAI_API_KEY;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        requests += 1;
        const body = JSON.parse(raw) as { input: string[]; encoding_format?: string };
        const vector = new Float32Array(1536).fill(0.01);
        const embedding =
          body.encoding_format === 'base64'
            ? Buffer.from(vector.buffer).toString('base64')
            : Array.from(vector);
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            object: 'list',
            data: body.input.map((_text, index) => ({ object: 'embedding', index, embedding })),
            model: 'text-embedding-3-small',
            usage: { prompt_tokens: body.input.length, total_tokens: body.input.length },
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
    process.env.OPENAI_API_KEY = 'OPENAI_KEY_MARKER';
  });

  afterAll(async () => {
    process.env.OPENAI_BASE_URL = savedBase;
    process.env.OPENAI_API_KEY = savedKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('embeds about 374 chunks in 4 requests and stages them in batches of 50', async () => {
    const text = 'Fictional roster line for the harbour depot. '
      .repeat(Math.ceil(MAX_DOC_CHARS / 40))
      .slice(0, MAX_DOC_CHARS - 500);
    expect(text.length).toBeGreaterThan(298_000);
    expect(text.length).toBeLessThanOrEqual(MAX_DOC_CHARS);

    const inserted: number[] = [];
    let publishArgs: Record<string, unknown> | null = null;
    const builder = (table: string) => {
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'is', 'order', 'update']) chain[m] = () => chain;
      chain.limit = async () => ({
        data: [{ id: 'src-new', processing_status: 'pending', drive_sync_fence: 0, metadata: {} }],
        error: null,
      });
      chain.insert = (rows: unknown) => {
        if (table === 'knowledge_embeddings_staging') {
          inserted.push((rows as unknown[]).length);
          return Promise.resolve({ data: null, error: null });
        }
        return {
          select: () => ({
            single: async () => ({ data: { id: 'src-new', drive_sync_fence: 0 }, error: null }),
          }),
        };
      };
      // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
      chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null });
      return chain;
    };
    const admin = {
      from: builder,
      rpc: async (name: string, args: Record<string, unknown>) => {
        if (name === 'ensure_drive_knowledge_source')
          return { data: [{ source_id: 'src-new', fence: 0 }], error: null };
        if (name === 'publish_knowledge_staging') {
          publishArgs = args;
          return { data: 'published', error: null };
        }
        return { data: 0, error: null };
      },
    };
    const drive = {
      files: {
        get: async () => ({
          data: {
            id: 'fictionalDocFile0000000000000000000000009',
            name: 'Fictional depot roster',
            mimeType: 'application/vnd.google-apps.document',
            modifiedTime: '2026-12-14T09:30:00.000Z',
          },
        }),
        export: async () => ({ data: text }),
      },
    };

    const result = await syncDocument({
      admin: admin as never,
      drive: () => drive as never,
      fileId: 'fictionalDocFile0000000000000000000000009',
      embed: async (texts) => {
        const { embeddings, totalTokens } = await embedTexts(texts);
        return { embeddings, totalTokens };
      },
    });

    const chunks = Math.ceil((text.length - 200) / 800);
    expect(result).toEqual({ status: 'processed', chunks });
    expect(requests).toBe(Math.ceil(chunks / 96));
    expect(inserted.every((n) => n <= 50)).toBe(true);
    expect(inserted.reduce((a, b) => a + b, 0)).toBe(chunks);
    expect(publishArgs).toMatchObject({ p_expected_chunks: chunks });
  }, 60_000);
});
