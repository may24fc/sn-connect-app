// @vitest-environment node
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Google Drive doc sync. Google, OpenAI, Inngest and Supabase are faked; the database functions
 * (staging publish and fence, channel check/advance, renewal lease, audit redaction) run against
 * local Postgres in tests/rls/drive-*.rls.test.ts.
 */

type Op = { method: string; args: unknown[] };
type Result = { data: unknown; error: { code?: string } | null };
type Responder = (table: string, ops: Op[]) => Result;

/** Chainable stand-in for supabase-js. `rpc(name)` is recorded as table `rpc:<name>`. */
function fakeAdmin(responder: Responder) {
  const queries: Array<{ table: string; ops: Op[] }> = [];
  const settleFor = (table: string, ops: Op[]) => Promise.resolve(responder(table, ops));
  const from = (table: string) => {
    const ops: Op[] = [];
    queries.push({ table, ops });
    const builder: Record<string, unknown> = {};
    for (const method of [
      'select',
      'insert',
      'update',
      'upsert',
      'delete',
      'eq',
      'is',
      'in',
      'lt',
      'order',
      'limit',
    ]) {
      builder[method] = (...args: unknown[]) => {
        ops.push({ method, args });
        return builder;
      };
    }
    builder.maybeSingle = () => settleFor(table, ops);
    builder.single = () => settleFor(table, ops);
    // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
    builder.then = (resolve: (value: Result) => unknown, reject: (reason: unknown) => unknown) =>
      settleFor(table, ops).then(resolve, reject);
    return builder;
  };
  const rpc = (name: string, args: unknown) => {
    const ops: Op[] = [{ method: 'rpc', args: [args] }];
    queries.push({ table: `rpc:${name}`, ops });
    return settleFor(`rpc:${name}`, ops);
  };
  return { client: { from, rpc }, queries };
}

const has = (ops: Op[], method: string) => ops.some((op) => op.method === method);
const argOf = (ops: Op[] | undefined, method: string) =>
  ops?.find((op) => op.method === method)?.args[0];

type Handler = (ctx: {
  event: { data: unknown };
  step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> };
}) => Promise<unknown>;

const configs = new Map<string, Record<string, unknown>>();
vi.mock('@/lib/inngest/client', () => ({
  inngest: {
    createFunction: (config: Record<string, unknown>, _trigger: unknown, handler: Handler) => {
      configs.set(String(config.id), config);
      return handler;
    },
    send: vi.fn(async () => ({ ids: ['evt'] })),
  },
}));

const driveFake = {
  files: { get: vi.fn(), export: vi.fn(), watch: vi.fn() },
  channels: { stop: vi.fn() },
};
vi.mock('googleapis', () => ({
  google: { auth: { GoogleAuth: class {} }, drive: () => driveFake },
}));

vi.mock('@hr-portal/ai', () => ({
  embedTexts: vi.fn(async (texts: string[]) => ({
    embeddings: texts.map(() => Array.from({ length: 1536 }, () => 0.012345678901234567)),
    totalTokens: texts.length * 10,
    requests: 1,
  })),
}));

let admin = fakeAdmin(() => ({ data: null, error: null }));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseAdminClient: () => admin.client }));
vi.mock('@/lib/audit', () => ({ insertAuditRow: vi.fn(async () => true) }));

const { NonRetriableError } = await import('inngest');
const { inngest } = await import('@/lib/inngest/client');
const { processDriveDoc, processDriveDocForced } = await import(
  '@/lib/inngest/functions/process-drive-doc'
);
const webhook = await import('@/app/api/webhooks/drive/route');
const poll = await import('@/app/api/cron/drive-doc-sync/route');
const { renewDriveWatches, needsRenewal, RENEW_MARGIN_MS } = await import(
  '@/lib/drive-sync/channels'
);
const { isStaleIndexing, STALE_INDEXING_MS, syncDocument } = await import('@/lib/drive-sync/sync');
const { insertAuditRow } = await import('@/lib/audit');
const { embedTexts } = await import('@hr-portal/ai');

const worker = processDriveDoc as unknown as Handler;
const forcedWorker = processDriveDocForced as unknown as Handler;
const FILE_ID = 'fictionalDocFile0000000000000000000000001';
const FILE_ID_2 = 'fictionalDocFile0000000000000000000000002';
const MODIFIED = '2026-12-14T09:30:00.000Z';
const DOC_MIME = 'application/vnd.google-apps.document';
const TOKEN_MARKER = 'WEBHOOK_TOKEN_MARKER';
const TITLE_MARKER = 'Fictional Harbour Roster TITLE_MARKER';
const TEXT_MARKER = 'DOC_TEXT_MARKER fictional notes on the harbour roster. ';
const STORED_FENCE = 2;

/** First sync: ensure creates the empty placeholder (fence 0), which lookups then find. */
const newSourceResponder: Responder = (table) => {
  if (table === 'rpc:ensure_drive_knowledge_source')
    return { data: [{ source_id: 'src-new', fence: 0 }], error: null };
  if (table === 'rpc:publish_knowledge_staging') return { data: 'published', error: null };
  if (table === 'rpc:discard_knowledge_staging') return { data: 0, error: null };
  if (table === 'knowledge_sources')
    return {
      data: [
        {
          id: 'src-new',
          processing_status: 'pending',
          updated_at: MODIFIED,
          is_active: false,
          drive_sync_fence: 0,
          drive_inactive_reason: 'drive_pending',
          metadata: { google_drive_file_id: FILE_ID },
        },
      ],
      error: null,
    };
  return { data: null, error: null };
};

/** A published, active source at `modified` whose fence is STORED_FENCE. */
function publishedResponder(
  modified: string,
  publish: unknown = 'published',
  extra: Record<string, unknown> = {}
): Responder {
  return (table, ops) => {
    if (table === 'knowledge_sources' && has(ops, 'select'))
      return {
        data: [
          {
            id: 'src-1',
            processing_status: 'ready',
            updated_at: modified,
            is_active: true,
            drive_sync_fence: STORED_FENCE,
            drive_inactive_reason: null,
            metadata: { google_drive_modified_time: modified },
            ...extra,
          },
        ],
        error: null,
      };
    if (table === 'rpc:ensure_drive_knowledge_source')
      return {
        data: [{ source_id: 'src-1', fence: extra.drive_sync_fence ?? STORED_FENCE }],
        error: null,
      };
    if (table === 'rpc:publish_knowledge_staging') return { data: publish, error: null };
    return { data: null, error: null };
  };
}

function recordingStep() {
  const ran: string[] = [];
  const outputs: unknown[] = [];
  return {
    ran,
    outputs,
    step: {
      run: async <T>(id: string, fn: () => Promise<T>) => {
        ran.push(id);
        const out = await fn();
        outputs.push(out);
        return out;
      },
    },
  };
}

/** The shape googleapis v8 throws: status on the error, reasons in response.data.error.errors. */
function googleError(status: number, reason?: string) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    status,
    response: {
      status,
      data: { error: { code: status, message: 'x', errors: reason ? [{ reason }] : [] } },
    },
  });
}

const runWorker = (handler: Handler, data: unknown = { fileId: FILE_ID }) =>
  handler({ event: { data }, step: recordingStep().step }).catch((e: unknown) => e);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'sync@fictional.example';
  process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY = 'PRIVATE_KEY_MARKER';
  process.env.OPENAI_API_KEY = 'OPENAI_KEY_MARKER';
  process.env.GOOGLE_DRIVE_WEBHOOK_TOKEN = TOKEN_MARKER;
  process.env.CRON_SECRET = 'CRON_SECRET_MARKER';
  process.env.GOOGLE_DRIVE_WATCH_FILE_IDS = FILE_ID;
  driveFake.files.get.mockResolvedValue({
    data: {
      id: FILE_ID,
      name: TITLE_MARKER,
      mimeType: DOC_MIME,
      modifiedTime: MODIFIED,
      trashed: false,
    },
  });
  driveFake.files.export.mockResolvedValue({ data: TEXT_MARKER.repeat(1000) });
  admin = fakeAdmin(newSourceResponder);
});

describe('function config', () => {
  it('debounces push/poll syncs per file and shares one per-file slot with the forced function', () => {
    const debounced = configs.get('process-drive-doc');
    const forced = configs.get('process-drive-doc-forced');
    expect(debounced).toMatchObject({ debounce: { key: 'event.data.fileId', period: '3m' } });
    expect(forced?.debounce).toBeUndefined();
    expect(debounced?.concurrency).toEqual(forced?.concurrency);
    expect(debounced?.concurrency).toMatchObject({ limit: 1, scope: 'env' });
  });
});

describe('revision check', () => {
  it('ends after the metadata step when the stored revision is current and ready', async () => {
    admin = fakeAdmin(publishedResponder(MODIFIED));
    const run = recordingStep();
    await expect(worker({ event: { data: { fileId: FILE_ID } }, step: run.step })).resolves.toEqual(
      {
        status: 'unchanged',
      }
    );
    expect(run.ran).toEqual(['check-revision']);
    expect(driveFake.files.export).not.toHaveBeenCalled();
  });

  it('the forced function re-syncs a current revision', async () => {
    admin = fakeAdmin(publishedResponder(MODIFIED));
    const run = recordingStep();
    await forcedWorker({ event: { data: { fileId: FILE_ID } }, step: run.step });
    expect(run.ran).toEqual(['check-revision', 'sync-document']);
    expect(admin.queries.some((q) => q.table === 'rpc:publish_knowledge_staging')).toBe(true);
  });

  it('the write step re-checks freshness, so a second queued run does not index again', async () => {
    admin = fakeAdmin(publishedResponder(MODIFIED));
    const result = await syncDocument({
      admin: admin.client as never,
      drive: () => driveFake as never,
      fileId: FILE_ID,
      embed: vi.fn(),
    });
    expect(result).toEqual({ status: 'unchanged' });
    expect(admin.queries.some((q) => q.table.startsWith('knowledge_embeddings'))).toBe(false);
  });

  it('a revoked source with an unchanged revision is not up to date', async () => {
    admin = fakeAdmin(
      publishedResponder(MODIFIED, 'published', {
        is_active: false,
        drive_inactive_reason: 'drive_revoked',
      })
    );
    const run = recordingStep();
    await worker({ event: { data: { fileId: FILE_ID } }, step: run.step });
    expect(run.ran).toEqual(['check-revision', 'sync-document']);
    expect(run.outputs[0]).toEqual({ action: 'sync', fence: STORED_FENCE });
  });
});

describe('staged publish (B1)', () => {
  it('stages outside the serving table and publishes once; step state holds counts only', async () => {
    admin = fakeAdmin(publishedResponder('2026-12-01T00:00:00.000Z'));
    const run = recordingStep();
    const result = await worker({ event: { data: { fileId: FILE_ID } }, step: run.step });
    expect(result).toEqual({ status: 'processed', chunks: expect.any(Number) });
    const state = JSON.stringify(run.outputs);
    expect(state.length).toBeLessThan(500);
    expect(state).not.toContain('MARKER');

    const inserts = admin.queries.filter(
      (q) => q.table === 'knowledge_embeddings_staging' && has(q.ops, 'insert')
    );
    expect(inserts.length).toBeGreaterThan(1);
    const runs = new Set(
      inserts.flatMap((q) =>
        (argOf(q.ops, 'insert') as Array<{ run_id: string }>).map((r) => r.run_id)
      )
    );
    expect(runs.size).toBe(1);
    const [runId] = [...runs];
    // The serving table is never written directly, and nothing updates a source outside publish.
    expect(admin.queries.some((q) => q.table === 'knowledge_embeddings')).toBe(false);
    expect(
      admin.queries.some(
        (q) => q.table.startsWith('knowledge_') && (has(q.ops, 'delete') || has(q.ops, 'update'))
      )
    ).toBe(false);
    const publish = admin.queries.find((q) => q.table === 'rpc:publish_knowledge_staging');
    expect(argOf(publish?.ops, 'rpc')).toMatchObject({
      p_source_id: 'src-1',
      p_run_id: runId,
      p_expected_fence: STORED_FENCE,
      p_modified_time: MODIFIED,
    });
    const audit = vi.mocked(insertAuditRow).mock.calls[0]?.[1];
    expect(JSON.stringify(audit)).not.toContain('MARKER');
  });

  it('a failed second insert discards the partial run and never publishes', async () => {
    let inserts = 0;
    const base = publishedResponder('2026-12-01T00:00:00.000Z');
    admin = fakeAdmin((table, ops) => {
      if (table === 'knowledge_embeddings_staging' && has(ops, 'insert')) {
        inserts += 1;
        return inserts === 2
          ? { data: null, error: { code: '08006' } }
          : { data: null, error: null };
      }
      return base(table, ops);
    });
    const error = await runWorker(worker);
    expect((error as Error).message).toBe('db_unavailable');
    expect(error).not.toBeInstanceOf(NonRetriableError);
    const tables = admin.queries.map((q) => q.table);
    expect(tables).not.toContain('rpc:publish_knowledge_staging');
    // Discarded before staging (leftovers) and again after the failure.
    expect(tables.filter((t) => t === 'rpc:discard_knowledge_staging')).toHaveLength(2);
  });

  it('a superseded publish discards its staging and reports superseded', async () => {
    admin = fakeAdmin(publishedResponder('2026-12-01T00:00:00.000Z', 'superseded'));
    const result = await syncDocument({
      admin: admin.client as never,
      drive: () => driveFake as never,
      fileId: FILE_ID,
      embed: async (texts) => ({ embeddings: texts.map(() => [0.1]), totalTokens: 1 }),
    });
    expect(result).toEqual({ status: 'superseded' });
    expect(admin.queries.filter((q) => q.table === 'rpc:discard_knowledge_staging')).toHaveLength(
      2
    );
  });

  it('a first sync ensures the placeholder in step 1, before any export, and publishes it', async () => {
    const run = recordingStep();
    driveFake.files.export.mockImplementation(async () => {
      // By export time the placeholder exists and the fence was read.
      expect(admin.queries.some((q) => q.table === 'rpc:ensure_drive_knowledge_source')).toBe(true);
      return { data: TEXT_MARKER.repeat(1000) };
    });
    await worker({ event: { data: { fileId: FILE_ID } }, step: run.step });
    expect(run.outputs[0]).toEqual({ action: 'sync', fence: 0 });
    expect(
      argOf(admin.queries.find((q) => q.table === 'rpc:ensure_drive_knowledge_source')?.ops, 'rpc')
    ).toEqual({ p_drive_file_id: FILE_ID });
    // The pipeline never inserts source rows itself.
    expect(admin.queries.some((q) => q.table === 'knowledge_sources' && has(q.ops, 'insert'))).toBe(
      false
    );
    const publish = admin.queries.find((q) => q.table === 'rpc:publish_knowledge_staging');
    expect(argOf(publish?.ops, 'rpc')).toMatchObject({
      p_source_id: 'src-new',
      p_expected_fence: 0,
    });
  });

  it('staging cleanup is scoped to this run', async () => {
    await runWorker(worker);
    const discards = admin.queries
      .filter((q) => q.table === 'rpc:discard_knowledge_staging')
      .map((q) => argOf(q.ops, 'rpc') as { p_run_id: string });
    const publish = argOf(
      admin.queries.find((q) => q.table === 'rpc:publish_knowledge_staging')?.ops,
      'rpc'
    ) as { p_run_id: string };
    expect(discards.length).toBeGreaterThan(0);
    expect(discards.every((d) => d.p_run_id === publish.p_run_id)).toBe(true);
  });
});

describe('revocation fence', () => {
  it('a fenced publish ends without retry and records nothing over the revocation', async () => {
    admin = fakeAdmin(publishedResponder('2026-12-01T00:00:00.000Z', 'fenced'));
    const error = await runWorker(worker);
    expect(error).toBeInstanceOf(NonRetriableError);
    expect((error as Error).message).toBe('sync_fenced');
    const tables = admin.queries.map((q) => q.table);
    // Staging dropped; no failure record, no status write, no second revoke.
    expect(tables.filter((t) => t === 'rpc:discard_knowledge_staging')).toHaveLength(2);
    expect(tables).not.toContain('drive_watch_channels');
    expect(tables).not.toContain('rpc:revoke_drive_knowledge_source');
    expect(insertAuditRow).not.toHaveBeenCalled();
  });

  it('a revocation between the steps stops the write step before the export', async () => {
    let ensures = 0;
    const base = publishedResponder('2026-12-01T00:00:00.000Z');
    admin = fakeAdmin((table, ops) => {
      if (table === 'rpc:ensure_drive_knowledge_source') {
        ensures += 1;
        return {
          data: [{ source_id: 'src-1', fence: STORED_FENCE + (ensures > 1 ? 1 : 0) }],
          error: null,
        };
      }
      return base(table, ops);
    });
    const error = await runWorker(worker);
    expect((error as Error).message).toBe('sync_fenced');
    expect(driveFake.files.export).not.toHaveBeenCalled();
  });

  it('a fence moved during the export stops the write step before embedding', async () => {
    let selects = 0;
    const base = publishedResponder('2026-12-01T00:00:00.000Z');
    admin = fakeAdmin((table, ops) => {
      const result = base(table, ops);
      if (table === 'knowledge_sources' && has(ops, 'select')) {
        selects += 1;
        const [row] = result.data as Array<Record<string, unknown>>;
        return {
          data: [{ ...row, drive_sync_fence: STORED_FENCE + (selects > 1 ? 1 : 0) }],
          error: null,
        };
      }
      return result;
    });
    const error = await runWorker(worker);
    expect((error as Error).message).toBe('sync_fenced');
    expect(embedTexts).not.toHaveBeenCalled();
    expect(admin.queries.some((q) => q.table === 'knowledge_embeddings_staging')).toBe(false);
  });
});

describe('cleared Doc (B2)', () => {
  it.each([[''], ['   \n  '], ['short']])('publishes an empty index for %j', async (text) => {
    driveFake.files.export.mockResolvedValue({ data: text });
    admin = fakeAdmin(publishedResponder('2026-12-01T00:00:00.000Z'));
    const result = await runWorker(worker);
    expect(result).toEqual({ status: 'cleared' });
    expect(embedTexts).not.toHaveBeenCalled();
    const publish = admin.queries.find((q) => q.table === 'rpc:publish_knowledge_staging');
    expect(argOf(publish?.ops, 'rpc')).toMatchObject({
      p_expected_chunks: 0,
      p_modified_time: MODIFIED,
    });
  });

  it('a non-string export is an export failure, not a clear', async () => {
    driveFake.files.export.mockResolvedValue({ data: { unexpected: true } });
    admin = fakeAdmin(publishedResponder('2026-12-01T00:00:00.000Z'));
    const error = await runWorker(worker);
    expect(error).toBeInstanceOf(NonRetriableError);
    expect((error as Error).message).toBe('google_export_failed');
    expect(admin.queries.some((q) => q.table === 'rpc:publish_knowledge_staging')).toBe(false);
  });
});

describe('failures', () => {
  const failureUpsert = () =>
    argOf(
      admin.queries.find((q) => q.table === 'drive_watch_channels' && has(q.ops, 'upsert'))?.ops,
      'upsert'
    );

  it.each<[string, () => void, string]>([
    [
      'an unsupported MIME type',
      () =>
        driveFake.files.get.mockResolvedValue({
          data: { id: FILE_ID, mimeType: 'application/pdf', modifiedTime: MODIFIED },
        }),
      'unsupported_mime_type',
    ],
    [
      'a plain 403',
      () => driveFake.files.get.mockRejectedValue(googleError(403, 'cannotExportFile')),
      'google_forbidden',
    ],
    [
      'missing Google credentials',
      () => {
        process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = '';
      },
      'google_not_configured',
    ],
  ])(
    'records %s, stops without retry, and keeps a published index serving',
    async (_l, arrange, code) => {
      arrange();
      const error = await runWorker(worker);
      expect(error).toBeInstanceOf(NonRetriableError);
      expect((error as Error).message).toBe(code);
      expect(failureUpsert()).toMatchObject({ file_id: FILE_ID, last_sync_error_code: code });
      // Only a never-published source is marked 'error'.
      const statusWrite = admin.queries.find(
        (q) => q.table === 'knowledge_sources' && has(q.ops, 'update')
      );
      expect(statusWrite?.ops).toContainEqual({
        method: 'eq',
        args: ['drive_inactive_reason', 'drive_pending'],
      });
      expect(admin.queries.some((q) => q.table === 'rpc:revoke_drive_knowledge_source')).toBe(
        false
      );
    }
  );

  it.each([
    ['404', googleError(404, 'notFound')],
    ['403 insufficientPermissions', googleError(403, 'insufficientPermissions')],
    ['403 insufficientFilePermissions', googleError(403, 'insufficientFilePermissions')],
  ])('lost access (%s) takes the source out of search', async (_l, failure) => {
    driveFake.files.get.mockRejectedValue(failure);
    const error = await runWorker(worker);
    expect(error).toBeInstanceOf(NonRetriableError);
    expect((error as Error).message).toBe('google_access_revoked');
    const revoke = admin.queries.find((q) => q.table === 'rpc:revoke_drive_knowledge_source');
    expect(argOf(revoke?.ops, 'rpc')).toEqual({ p_drive_file_id: FILE_ID });
  });

  it('a trashed Doc counts as lost access', async () => {
    driveFake.files.get.mockResolvedValue({
      data: { id: FILE_ID, mimeType: DOC_MIME, modifiedTime: MODIFIED, trashed: true },
    });
    expect(((await runWorker(worker)) as Error).message).toBe('google_access_revoked');
  });

  it.each([['23502'], ['22P02']])(
    'stops without retry on deterministic DB error %s',
    async (code) => {
      admin = fakeAdmin((table, ops) =>
        table === 'rpc:ensure_drive_knowledge_source'
          ? { data: null, error: { code } }
          : newSourceResponder(table, ops)
      );
      const error = await runWorker(worker);
      expect(error).toBeInstanceOf(NonRetriableError);
      expect((error as Error).message).toBe('db_constraint');
    }
  );

  it.each([['PGRST204'], ['42703'], ['08006'], ['57014']])(
    'retries DB error %s (schema cache, connection, timeout)',
    async (code) => {
      admin = fakeAdmin((table, ops) =>
        table === 'rpc:ensure_drive_knowledge_source'
          ? { data: null, error: { code } }
          : newSourceResponder(table, ops)
      );
      const error = await runWorker(worker);
      expect(error).not.toBeInstanceOf(NonRetriableError);
      expect((error as Error).message).toBe('db_unavailable');
    }
  );

  it.each([
    ['429', googleError(429)],
    ['503', googleError(503)],
    ['403 userRateLimitExceeded (nested reason)', googleError(403, 'userRateLimitExceeded')],
    ['403 rateLimitExceeded (nested reason)', googleError(403, 'rateLimitExceeded')],
    ['a network error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
  ])('leaves %s retriable, with the code as the only message', async (_l, failure) => {
    driveFake.files.get.mockRejectedValue(failure);
    const error = await runWorker(worker);
    expect(error).not.toBeInstanceOf(NonRetriableError);
    expect((error as Error).message).toBe('google_unavailable');
    expect(admin.queries.some((q) => q.table === 'drive_watch_channels')).toBe(false);
  });

  it('rejects an event without a valid file id', async () => {
    expect(await runWorker(worker, { fileId: '../x' })).toBeInstanceOf(NonRetriableError);
  });
});

function notification(headers: Record<string, string>) {
  return new NextRequest('https://hub.fictional.example/api/webhooks/drive', {
    method: 'POST',
    headers: {
      'x-goog-channel-token': TOKEN_MARKER,
      'x-goog-channel-id': 'dw-channel-current',
      'x-goog-resource-id': 'resource-1',
      'x-goog-resource-state': 'update',
      'x-goog-message-number': '7',
      'x-goog-changed': 'content',
      ...headers,
    },
  });
}

function channelResponder(verdict: string | null, advanced = true): Responder {
  return (table) => {
    if (table === 'rpc:drive_channel_check')
      return { data: verdict ? [{ file_id: FILE_ID, verdict }] : [], error: null };
    if (table === 'rpc:drive_channel_advance') return { data: advanced, error: null };
    return { data: null, error: null };
  };
}

describe('Drive webhook', () => {
  it('checks, then queues with an idempotent id, then advances the cursor', async () => {
    admin = fakeAdmin(channelResponder('accepted'));
    const response = await webhook.POST(notification({}));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(inngest.send).toHaveBeenCalledWith({
      id: 'drive-push:dw-channel-current:7',
      name: 'drive/document.updated',
      data: { fileId: FILE_ID, trigger: 'push' },
    });
    expect(admin.queries.map((q) => q.table)).toEqual([
      'rpc:drive_channel_check',
      'rpc:drive_channel_advance',
    ]);
    expect(vi.mocked(inngest.send).mock.invocationCallOrder[0]).toBeGreaterThan(0);
    expect(argOf(admin.queries[1]?.ops, 'rpc')).toEqual({
      p_channel_id: 'dw-channel-current',
      p_resource_id: 'resource-1',
      p_message_number: 7,
    });
  });

  it.each([
    ['stale channel', null],
    ['duplicate', 'duplicate'],
    ['expired channel', 'expired'],
  ])('acknowledges a %s with the same 200 and queues nothing', async (_l, verdict) => {
    admin = fakeAdmin(channelResponder(verdict));
    const response = await webhook.POST(notification({}));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(inngest.send).not.toHaveBeenCalled();
    expect(admin.queries.some((q) => q.table === 'rpc:drive_channel_advance')).toBe(false);
  });

  it('a failed dispatch returns 503 without advancing, and the redelivery queues it', async () => {
    admin = fakeAdmin(channelResponder('accepted'));
    vi.mocked(inngest.send).mockRejectedValueOnce(new Error('inngest down'));
    const first = await webhook.POST(notification({}));
    expect(first.status).toBe(503);
    expect(admin.queries.some((q) => q.table === 'rpc:drive_channel_advance')).toBe(false);

    const redelivery = await webhook.POST(notification({}));
    expect(redelivery.status).toBe(200);
    expect(inngest.send).toHaveBeenCalledTimes(2);
    expect(admin.queries.filter((q) => q.table === 'rpc:drive_channel_advance')).toHaveLength(1);
  });

  it('acknowledges non-content updates, sync messages and malformed headers without a lookup', async () => {
    for (const headers of [
      { 'x-goog-changed': 'permissions' },
      { 'x-goog-resource-state': 'sync' },
      { 'x-goog-message-number': 'abc' },
    ]) {
      const response = await webhook.POST(notification(headers));
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(admin.queries).toHaveLength(0);
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('queues on trash so the sync can take the Doc out of search', async () => {
    admin = fakeAdmin(channelResponder('accepted'));
    await webhook.POST(notification({ 'x-goog-resource-state': 'trash' }));
    expect(inngest.send).toHaveBeenCalledTimes(1);
  });

  it('rejects a wrong token with 403', async () => {
    const response = await webhook.POST(notification({ 'x-goog-channel-token': 'WRONG_MARKER' }));
    expect(response.status).toBe(403);
  });
});

describe('watch renewal', () => {
  const now = new Date('2026-12-15T01:00:00.000Z');
  const base = {
    fileIds: [FILE_ID],
    webhookAddress: 'https://hub.fictional.example/api/webhooks/drive',
    webhookToken: TOKEN_MARKER,
    now,
  };

  function stored(expiresAt: string, pendingStops: unknown[] = [], claimed = true) {
    return fakeAdmin((table, ops) => {
      if (table === 'rpc:claim_drive_channel_renewal') return { data: claimed, error: null };
      if (table === 'drive_watch_channels' && has(ops, 'select'))
        return {
          data: {
            file_id: FILE_ID,
            channel_id: 'dw-old',
            resource_id: 'res-old',
            expires_at: expiresAt,
            pending_stops: pendingStops,
          },
          error: null,
        };
      return { data: null, error: null };
    });
  }

  const renew = (always: boolean) =>
    renewDriveWatches({ ...base, always, admin: admin.client as never, drive: driveFake as never });

  const updates = () =>
    admin.queries
      .filter((q) => q.table === 'drive_watch_channels' && has(q.ops, 'update'))
      .map((q) => argOf(q.ops, 'update') as Record<string, unknown>);

  it('stores the new channel before stopping the old one, at the 24 h maximum', async () => {
    admin = stored(new Date(now.getTime() + 60_000).toISOString());
    const order: string[] = [];
    let storedAt = -1;
    driveFake.files.watch.mockImplementation(async () => {
      order.push('watch');
      return { data: { resourceId: 'res-new', expiration: String(now.getTime() + 86_400_000) } };
    });
    driveFake.channels.stop.mockImplementation(async () => {
      storedAt = updates().findIndex((values) => values.channel_id !== undefined);
      order.push('stop');
      return {};
    });
    const [outcome] = await renew(true);
    expect(outcome).toMatchObject({ action: 'renewed', stopped: 1, stopsPending: 0 });
    expect(order).toEqual(['watch', 'stop']);
    // The store update had already been issued when the stop ran.
    expect(storedAt).toBe(0);
    const watchArgs = driveFake.files.watch.mock.calls[0]?.[0];
    expect(watchArgs.requestBody.id).toMatch(/^dw-[0-9a-f-]{36}$/);
    expect(Number(watchArgs.requestBody.expiration)).toBe(now.getTime() + 86_400_000);
    expect(updates()[0]).toMatchObject({
      channel_id: watchArgs.requestBody.id,
      resource_id: 'res-new',
    });
    expect(driveFake.channels.stop).toHaveBeenCalledWith(
      { requestBody: { id: 'dw-old', resourceId: 'res-old' } },
      expect.anything()
    );
  });

  it('keeps a failed stop for the next run, and retries it then', async () => {
    admin = stored(new Date(now.getTime() + 60_000).toISOString());
    driveFake.files.watch.mockResolvedValue({
      data: { resourceId: 'res-new', expiration: String(now.getTime() + 86_400_000) },
    });
    driveFake.channels.stop.mockRejectedValueOnce(googleError(500));
    const [first] = await renew(true);
    expect(first).toMatchObject({ action: 'renewed', stopsPending: 1 });
    const kept = updates().find((values) => 'pending_stops' in values && !('channel_id' in values));
    expect(kept?.pending_stops).toEqual([{ id: 'dw-old', resourceId: 'res-old' }]);

    admin = stored(new Date(now.getTime() + 60_000).toISOString(), [
      { id: 'dw-older', resourceId: 'res-older' },
    ]);
    driveFake.channels.stop.mockResolvedValue({});
    const [second] = await renew(true);
    expect(second).toMatchObject({ action: 'renewed', stopped: 2, stopsPending: 0 });
    expect(driveFake.channels.stop).toHaveBeenCalledWith(
      { requestBody: { id: 'dw-older', resourceId: 'res-older' } },
      expect.anything()
    );
  });

  it('skips a file whose renewal lease another run holds', async () => {
    admin = stored(new Date(now.getTime() + 60_000).toISOString(), [], false);
    const [outcome] = await renew(true);
    expect(outcome).toEqual({ fileId: FILE_ID, action: 'busy' });
    expect(driveFake.files.watch).not.toHaveBeenCalled();
  });

  it('manual renewal keeps a channel that is not near expiry; the daily cron renews anyway', async () => {
    const later = new Date(now.getTime() + RENEW_MARGIN_MS + 60_000).toISOString();
    admin = stored(later);
    expect((await renew(false))[0]).toMatchObject({ action: 'kept' });
    expect(driveFake.files.watch).not.toHaveBeenCalled();

    admin = stored(later);
    driveFake.files.watch.mockResolvedValue({
      data: { resourceId: 'res-new', expiration: String(now.getTime() + 86_400_000) },
    });
    driveFake.channels.stop.mockResolvedValue({});
    expect((await renew(true))[0]).toMatchObject({ action: 'renewed' });
  });

  it('releases the lease even when the watch call fails', async () => {
    admin = stored(new Date(now.getTime() + 60_000).toISOString());
    driveFake.files.watch.mockRejectedValue(googleError(403, 'insufficientPermissions'));
    expect((await renew(true))[0]).toMatchObject({ action: 'failed', code: 'google_403' });
    expect(updates()).toContainEqual({ renewal_claimed_until: null });
  });

  it('treats a missing channel as due', () => {
    expect(needsRenewal(null, now)).toBe(true);
  });
});

describe('poll', () => {
  const now = new Date('2026-12-15T02:00:00.000Z');
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

  it('treats a never-published indexing source older than 30 minutes as stale', () => {
    const source = { id: 's', metadata: {}, processing_status: 'indexing' };
    expect(isStaleIndexing({ ...source, updated_at: ago(STALE_INDEXING_MS + 1000) }, now)).toBe(
      true
    );
    expect(isStaleIndexing({ ...source, updated_at: ago(60_000) }, now)).toBe(false);
    expect(
      isStaleIndexing(
        { ...source, processing_status: 'ready', updated_at: ago(STALE_INDEXING_MS * 4) },
        now
      )
    ).toBe(false);
  });

  const pollRequest = (query = '') =>
    new NextRequest(`https://hub.fictional.example/api/cron/drive-doc-sync${query}`, {
      headers: { authorization: 'Bearer CRON_SECRET_MARKER' },
    });

  it('re-queues a stale indexing source even when its revision matches', async () => {
    admin = fakeAdmin(() => ({
      data: [
        {
          id: 'src',
          processing_status: 'indexing',
          updated_at: '2020-01-01T00:00:00.000Z',
          metadata: { google_drive_modified_time: MODIFIED },
        },
      ],
      error: null,
    }));
    const body = await (await poll.GET(pollRequest())).json();
    expect(body.results).toEqual([{ fileId: FILE_ID, action: 'queued', reason: 'stale_indexing' }]);
  });

  it('queues a missing source with a per-revision event id', async () => {
    admin = fakeAdmin(() => ({ data: [], error: null }));
    await poll.GET(pollRequest());
    expect(inngest.send).toHaveBeenCalledWith({
      id: `drive-poll:${FILE_ID}:${MODIFIED}`,
      name: 'drive/document.updated',
      data: { fileId: FILE_ID, trigger: 'poll' },
    });
  });

  it('force goes to the forced function', async () => {
    admin = fakeAdmin(() => ({ data: [], error: null }));
    await poll.GET(pollRequest('?force=1'));
    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'drive/document.force-sync', data: { fileId: FILE_ID } })
    );
  });

  it('isolates a failing file: a lookup or dispatch failure does not strand the rest', async () => {
    process.env.GOOGLE_DRIVE_WATCH_FILE_IDS = `${FILE_ID},${FILE_ID_2}`;
    let lookups = 0;
    admin = fakeAdmin((table) => {
      if (table !== 'knowledge_sources') return { data: [], error: null };
      lookups += 1;
      return lookups === 1 ? { data: null, error: { code: '08006' } } : { data: [], error: null };
    });
    const body = await (await poll.GET(pollRequest())).json();
    expect(body.results).toEqual([
      { fileId: FILE_ID, action: 'skipped', reason: 'db_unavailable' },
      { fileId: FILE_ID_2, action: 'queued', reason: 'missing_source' },
    ]);

    vi.mocked(inngest.send).mockRejectedValueOnce(new Error('inngest down'));
    admin = fakeAdmin(() => ({ data: [], error: null }));
    const second = await (await poll.GET(pollRequest())).json();
    expect(second.results.map((r: { reason: string }) => r.reason)).toEqual([
      'dispatch_failed',
      'missing_source',
    ]);
  });

  it('defers the remaining files once the time budget is spent', async () => {
    process.env.GOOGLE_DRIVE_WATCH_FILE_IDS = `${FILE_ID},${FILE_ID_2}`;
    admin = fakeAdmin(() => ({ data: [], error: null }));
    const realNow = Date.now;
    let calls = 0;
    const spy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + (calls++ > 1 ? 60_000 : 0));
    try {
      const body = await (await poll.GET(pollRequest())).json();
      expect(body.results[1]).toEqual({ fileId: FILE_ID_2, action: 'skipped', reason: 'deferred' });
    } finally {
      spy.mockRestore();
    }
  });

  it('starts from the least recently checked file and records each check', async () => {
    process.env.GOOGLE_DRIVE_WATCH_FILE_IDS = `${FILE_ID},${FILE_ID_2}`;
    admin = fakeAdmin((table, ops) =>
      table === 'drive_watch_channels' && has(ops, 'select')
        ? {
            data: [
              { file_id: FILE_ID, last_checked_at: '2026-12-14T02:00:00.000Z' },
              { file_id: FILE_ID_2, last_checked_at: null },
            ],
            error: null,
          }
        : { data: [], error: null }
    );
    const body = await (await poll.GET(pollRequest())).json();
    expect(body.results.map((r: { fileId: string }) => r.fileId)).toEqual([FILE_ID_2, FILE_ID]);
    const checks = admin.queries
      .filter((q) => q.table === 'drive_watch_channels' && has(q.ops, 'upsert'))
      .map((q) => (argOf(q.ops, 'upsert') as { file_id: string }).file_id);
    expect(checks).toEqual([FILE_ID_2, FILE_ID]);
  });

  it('a deferred file leads the next run', async () => {
    process.env.GOOGLE_DRIVE_WATCH_FILE_IDS = `${FILE_ID},${FILE_ID_2}`;
    admin = fakeAdmin((table, ops) =>
      table === 'drive_watch_channels' && has(ops, 'select')
        ? {
            data: [
              { file_id: FILE_ID, last_checked_at: '2026-12-15T02:00:00.000Z' },
              { file_id: FILE_ID_2, last_checked_at: '2026-12-13T02:00:00.000Z' },
            ],
            error: null,
          }
        : { data: [], error: null }
    );
    const body = await (await poll.GET(pollRequest())).json();
    expect(body.results[0].fileId).toBe(FILE_ID_2);
  });

  it('re-queues a revoked source once Drive is readable again, even without an edit', async () => {
    admin = fakeAdmin(
      publishedResponder(MODIFIED, 'published', {
        is_active: false,
        drive_inactive_reason: 'drive_revoked',
        drive_sync_fence: 3,
      })
    );
    const body = await (await poll.GET(pollRequest())).json();
    expect(body.results).toEqual([
      { fileId: FILE_ID, action: 'queued', reason: 'access_restored' },
    ]);
    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({ id: `drive-poll:${FILE_ID}:${MODIFIED}:restored:3` })
    );
  });

  it('takes a source with revoked access out of search without a job run', async () => {
    driveFake.files.get.mockRejectedValue(googleError(404, 'notFound'));
    const body = await (await poll.GET(pollRequest())).json();
    expect(body.results[0]).toMatchObject({ reason: 'google_access_revoked' });
    expect(admin.queries.some((q) => q.table === 'rpc:revoke_drive_knowledge_source')).toBe(true);
    expect(inngest.send).not.toHaveBeenCalled();
  });

  it('rejects the spoofable x-vercel-cron header without the secret', async () => {
    const response = await poll.GET(
      new NextRequest('https://hub.fictional.example/api/cron/drive-doc-sync', {
        headers: { 'x-vercel-cron': '1' },
      })
    );
    expect(response.status).toBe(401);
  });
});
