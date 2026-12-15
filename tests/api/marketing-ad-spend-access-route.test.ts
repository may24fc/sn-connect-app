import {
  ensureDefaultMarketingPlatforms,
  getMarketingAuthedContext,
} from '@/app/api/marketing/_lib';
import { POST as IMPORT_POST } from '@/app/api/marketing/ad-spend/import/route';
import { GET, POST } from '@/app/api/marketing/ad-spend/route';
import { adSpendNoSubmitAccessMessage } from '@/lib/marketing-ad-spend-access';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/api/marketing/_lib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/marketing/_lib')>();
  return {
    ...actual,
    getMarketingAuthedContext: vi.fn(),
    ensureDefaultMarketingPlatforms: vi.fn(),
    ensureDefaultCampaignForPlatform: vi.fn(async () => 'campaign-1'),
  };
});
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { bulkImports: {} },
  enforceRateLimit: vi.fn(async () => null),
}));

const USER = 'user-alex-rivera';
const OTHER_USER = 'user-sam-lee';
const META = '00000000-0000-4000-8000-000000000001';
const TIKTOK = '00000000-0000-4000-8000-000000000006';
const PLATFORMS = [
  { id: META, name: 'Meta Ads', code: 'meta' },
  { id: TIKTOK, name: 'TikTok Ads', code: 'tiktok' },
];

type Row = Record<string, unknown>;
type Predicate = (row: Row) => boolean;

/**
 * Awaitable Supabase query-builder fake that really applies eq / is / in / gte / lt / limit to
 * in-memory rows, so a route that drops one of those filters gets the wrong rows back.
 */
function table(rows: Row[], options: { error?: boolean; inserts?: Row[] } = {}) {
  const predicates: Predicate[] = [];
  let max: number | null = null;
  const result = () => {
    if (options.error) return { data: null, error: { code: 'XX000', message: 'boom' } };
    const matched = rows.filter((row) => predicates.every((test) => test(row)));
    return { data: max === null ? matched : matched.slice(0, max), error: null };
  };
  const builder = {
    select: () => builder,
    order: () => builder,
    eq: (column: string, value: unknown) => {
      predicates.push((row) => row[column] === value);
      return builder;
    },
    is: (column: string, value: null) => {
      predicates.push((row) => (row[column] ?? null) === value);
      return builder;
    },
    in: (column: string, values: unknown[]) => {
      predicates.push((row) => values.includes(row[column]));
      return builder;
    },
    gte: (column: string, value: string) => {
      predicates.push((row) => String(row[column]) >= value);
      return builder;
    },
    lt: (column: string, value: string) => {
      predicates.push((row) => String(row[column]) < value);
      return builder;
    },
    limit: (count: number) => {
      max = count;
      return builder;
    },
    insert: (payload: Row) => {
      options.inserts?.push(payload);
      return builder;
    },
    single: async () => ({ data: { id: 'entry-new' }, error: null }),
    maybeSingle: async () => {
      const { data, error } = result();
      if (error) return { data: null, error };
      if ((data ?? []).length > 1) {
        return { data: null, error: { code: 'PGRST116', message: 'multiple rows' } };
      }
      return { data: data?.[0] ?? null, error: null };
    },
    // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
    then: (resolve: (value: ReturnType<typeof result>) => unknown) =>
      Promise.resolve(result()).then(resolve),
  };
  return builder;
}

type Grant = {
  platform_id: string;
  can_view_overview: boolean;
  can_submit: boolean;
  deleted_at?: string | null;
  user_id?: string;
};

function entry(id: string, platformId: string, amount: number, date = '2026-11-04'): Row {
  return {
    id,
    platform_id: platformId,
    entry_date: date,
    transaction_id: id.toUpperCase(),
    payment_method: 'Card',
    amount,
    invoice_reference: 'https://example.com/invoice.pdf',
    invoice_file_name: 'invoice.pdf',
    currency: 'AUD',
    notes: null,
    submitted_by: OTHER_USER,
    created_at: `${date}T00:00:00.000Z`,
    deleted_at: null,
    marketing_platforms: { name: platformId === META ? 'Meta Ads' : 'TikTok Ads' },
  };
}

const DEFAULT_ENTRIES = [entry('m-1', META, 100), entry('t-1', TIKTOK, 250)];

function mockContext(options: {
  role: string;
  workspaceAccessLevel?: 'read' | 'write' | null;
  grants?: Grant[];
  entries?: Row[];
  grantError?: boolean;
}) {
  const grants = (options.grants ?? []).map((grant) => ({
    user_id: USER,
    deleted_at: null,
    ...grant,
  }));
  const inserts: Row[] = [];
  const from = vi.fn((name: string) => {
    if (name === 'marketing_access_grants') {
      return table(grants, { error: options.grantError === true });
    }
    if (name === 'marketing_entries') {
      return table(options.entries ?? DEFAULT_ENTRIES, { inserts });
    }
    throw new Error(`Unexpected table: ${name}`);
  });
  vi.mocked(getMarketingAuthedContext).mockResolvedValue({
    ok: true,
    user: { id: USER },
    role: options.role,
    hasAccessGrant: true,
    workspaceAccessLevel: options.workspaceAccessLevel ?? null,
    supabaseAdmin: { from },
  } as never);
  return { inserts };
}

type GetBody = {
  data: {
    platforms: Array<{ id: string; canSubmit: boolean; canImport: boolean }>;
    entries: Array<{ id: string; platformId: string }>;
    overview: { totalByPlatform: Array<{ platform: string; total: string; isTotal?: boolean }> };
  };
};

async function getAdSpend() {
  const response = await GET(
    new NextRequest('http://localhost/api/marketing/ad-spend?period=2026')
  );
  return { status: response.status, body: (await response.json()) as GetBody };
}

async function getAccess() {
  const { status, body } = await getAdSpend();
  expect(status).toBe(200);
  const flags = Object.fromEntries(
    body.data.platforms.map((p) => [p.id, { canSubmit: p.canSubmit, canImport: p.canImport }])
  );
  return {
    flags,
    entryIds: body.data.entries.map((e) => e.id).sort(),
    totals: body.data.overview.totalByPlatform,
  };
}

function postEntry(platformId: string) {
  return POST(
    new NextRequest('http://localhost/api/marketing/ad-spend', {
      method: 'POST',
      body: JSON.stringify({
        platformId,
        entryDate: '2026-11-10',
        amount: 120.5,
        transactionId: 'TT-0002',
        paymentMethod: 'Card',
        invoiceReference: 'https://example.com/invoice.pdf',
        invoiceFileName: 'invoice.pdf',
      }),
    })
  );
}

function importCsv(csv: string) {
  return IMPORT_POST(
    new NextRequest('http://localhost/api/marketing/ad-spend/import', { method: 'POST', body: csv })
  );
}

const BOTH_PLATFORMS_CSV = [
  'date,platform,transactionId,amount,currency',
  '2026-11-10,meta,M-NEW-1,10,AUD',
  '2026-11-11,tiktok,T-NEW-1,20,AUD',
].join('\n');

const TIKTOK_NO_ACCESS = adSpendNoSubmitAccessMessage(['TikTok Ads']);
const BOTH = { canSubmit: true, canImport: true };
const NONE = { canSubmit: false, canImport: false };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(ensureDefaultMarketingPlatforms).mockResolvedValue(PLATFORMS as never);
});

describe('GET /api/marketing/ad-spend access flags', () => {
  it('admin: submit and import everywhere, sees every entry', async () => {
    mockContext({ role: 'admin' });
    const { flags, entryIds, totals } = await getAccess();
    expect(flags).toEqual({ [META]: BOTH, [TIKTOK]: BOTH });
    expect(entryIds).toEqual(['m-1', 't-1']);
    expect(totals.at(-1)).toMatchObject({ platform: 'Total', total: '$350.00' });
  });

  it('workspace writer without grants: submit everywhere, import nowhere', async () => {
    mockContext({ role: 'workspace_user', workspaceAccessLevel: 'write' });
    const { flags, entryIds } = await getAccess();
    const writerOnly = { canSubmit: true, canImport: false };
    expect(flags).toEqual({ [META]: writerOnly, [TIKTOK]: writerOnly });
    expect(entryIds).toEqual(['m-1', 't-1']);
  });

  it('follows can_submit per grant; a view-only grant gives neither flag', async () => {
    mockContext({
      role: 'employee',
      grants: [
        { platform_id: META, can_view_overview: true, can_submit: true },
        { platform_id: TIKTOK, can_view_overview: true, can_submit: false },
      ],
    });
    const { flags, entryIds } = await getAccess();
    expect(flags).toEqual({ [META]: BOTH, [TIKTOK]: NONE });
    expect(entryIds).toEqual(['m-1', 't-1']);
  });

  it('no grant row: no flags and no entries for that platform', async () => {
    mockContext({
      role: 'employee',
      workspaceAccessLevel: 'read',
      grants: [{ platform_id: META, can_view_overview: true, can_submit: true }],
    });
    const { flags, entryIds, totals } = await getAccess();
    expect(flags).toEqual({ [META]: BOTH, [TIKTOK]: NONE });
    expect(entryIds).toEqual(['m-1']);
    expect(totals.map((row) => row.platform)).toEqual(['Meta Ads', 'Total']);
  });

  it('ignores a revoked (deleted) grant', async () => {
    mockContext({
      role: 'employee',
      grants: [
        { platform_id: META, can_view_overview: true, can_submit: true },
        {
          platform_id: TIKTOK,
          can_view_overview: true,
          can_submit: true,
          deleted_at: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const { flags, entryIds } = await getAccess();
    expect(flags).toEqual({ [META]: BOTH, [TIKTOK]: NONE });
    expect(entryIds).toEqual(['m-1']);
  });

  it('ignores another user’s grant', async () => {
    mockContext({
      role: 'employee',
      grants: [
        { platform_id: META, can_view_overview: true, can_submit: true },
        { platform_id: TIKTOK, can_view_overview: true, can_submit: true, user_id: OTHER_USER },
      ],
    });
    const { flags } = await getAccess();
    expect(flags[TIKTOK]).toEqual(NONE);
  });

  it('submit-only grant: can submit, but entries and totals stay hidden', async () => {
    mockContext({
      role: 'employee',
      grants: [
        { platform_id: META, can_view_overview: true, can_submit: false },
        { platform_id: TIKTOK, can_view_overview: false, can_submit: true },
      ],
    });
    const { flags, entryIds, totals } = await getAccess();
    expect(flags).toEqual({ [META]: NONE, [TIKTOK]: BOTH });
    expect(entryIds).toEqual(['m-1']);
    expect(totals).toEqual([
      { platform: 'Meta Ads', total: '$100.00' },
      { platform: 'Total', total: '$100.00', isTotal: true },
    ]);
  });

  it('duplicate active grants count once', async () => {
    mockContext({
      role: 'employee',
      grants: [
        { platform_id: TIKTOK, can_view_overview: true, can_submit: true },
        { platform_id: TIKTOK, can_view_overview: true, can_submit: true },
      ],
    });
    const { flags, entryIds } = await getAccess();
    expect(flags).toEqual({ [META]: NONE, [TIKTOK]: BOTH });
    expect(entryIds).toEqual(['t-1']);
  });

  it('fails closed with 500 when the grants query fails', async () => {
    mockContext({ role: 'employee', grantError: true });
    const { status, body } = await getAdSpend();
    expect(status).toBe(500);
    expect(body).toEqual({ error: 'Failed to load access grants' });
  });

  it('logs only a fixed event and the error code on grant failure', async () => {
    mockContext({ role: 'employee', grantError: true });
    await getAdSpend();
    expect(console.error).toHaveBeenCalledWith('marketing_ad_spend_grants_lookup_failed', {
      code: 'XX000',
    });
  });
});

describe('POST /api/marketing/ad-spend submit access', () => {
  it('403 names the platform when there is no submit grant', async () => {
    const { inserts } = mockContext({
      role: 'employee',
      grants: [{ platform_id: TIKTOK, can_view_overview: true, can_submit: false }],
    });
    const response = await postEntry(TIKTOK);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "You don't have access to add TikTok Ads entries. Ask an admin to grant access.",
    });
    expect(inserts).toHaveLength(0);
  });

  it('403 when the only submit grant is revoked', async () => {
    mockContext({
      role: 'employee',
      grants: [
        {
          platform_id: TIKTOK,
          can_view_overview: true,
          can_submit: true,
          deleted_at: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const response = await postEntry(TIKTOK);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: TIKTOK_NO_ACCESS });
  });

  it('201 with a submit grant for that platform', async () => {
    const { inserts } = mockContext({
      role: 'employee',
      grants: [{ platform_id: TIKTOK, can_view_overview: false, can_submit: true }],
    });
    const response = await postEntry(TIKTOK);
    expect(response.status).toBe(201);
    expect(inserts).toHaveLength(1);
  });

  it('201 with two duplicate active grants (no 500)', async () => {
    mockContext({
      role: 'employee',
      grants: [
        { platform_id: TIKTOK, can_view_overview: true, can_submit: true },
        { platform_id: TIKTOK, can_view_overview: true, can_submit: true },
      ],
    });
    const response = await postEntry(TIKTOK);
    expect(response.status).toBe(201);
  });

  it('201 for a workspace writer without grants', async () => {
    mockContext({ role: 'workspace_user', workspaceAccessLevel: 'write' });
    const response = await postEntry(META);
    expect(response.status).toBe(201);
  });

  it('fails closed with 500 when the grant lookup fails', async () => {
    mockContext({ role: 'employee', grantError: true });
    const response = await postEntry(TIKTOK);
    expect(response.status).toBe(500);
    expect(console.error).toHaveBeenCalledWith('marketing_ad_spend_submit_grant_lookup_failed', {
      code: 'XX000',
    });
  });
});

describe('POST /api/marketing/ad-spend/import access and validation', () => {
  it('403 names the platforms without submit access and inserts nothing', async () => {
    const { inserts } = mockContext({
      role: 'employee',
      grants: [{ platform_id: META, can_view_overview: true, can_submit: true }],
    });
    const response = await importCsv(BOTH_PLATFORMS_CSV);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: TIKTOK_NO_ACCESS });
    expect(inserts).toHaveLength(0);
  });

  it('403 for a workspace writer without grants, and inserts nothing', async () => {
    const { inserts } = mockContext({ role: 'workspace_user', workspaceAccessLevel: 'write' });
    const response = await importCsv(BOTH_PLATFORMS_CSV);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: adSpendNoSubmitAccessMessage(['Meta Ads', 'TikTok Ads']),
    });
    expect(inserts).toHaveLength(0);
  });

  it('imports when the user holds submit grants for every row platform (duplicates ok)', async () => {
    const { inserts } = mockContext({
      role: 'employee',
      grants: [
        { platform_id: META, can_view_overview: false, can_submit: true },
        { platform_id: TIKTOK, can_view_overview: false, can_submit: true },
        { platform_id: TIKTOK, can_view_overview: false, can_submit: true },
      ],
    });
    const response = await importCsv(BOTH_PLATFORMS_CSV);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { inserted: 2, duplicates: 0 } });
    expect(inserts).toHaveLength(2);
  });

  it('admin imports without grants', async () => {
    const { inserts } = mockContext({ role: 'admin' });
    const response = await importCsv(BOTH_PLATFORMS_CSV);
    expect(response.status).toBe(200);
    expect(inserts).toHaveLength(2);
  });

  it('rejects a non-http invoice link with 400 for every caller', async () => {
    for (const invoice of ['javascript:alert(1)', 'ftp://example.com/invoice.pdf']) {
      const { inserts } = mockContext({ role: 'admin' });
      const response = await importCsv(
        [
          'date,platform,transactionId,amount,currency,invoiceReference',
          `2026-11-10,meta,M-NEW-2,10,AUD,${invoice}`,
        ].join('\n')
      );
      expect(response.status).toBe(400);
      expect(inserts).toHaveLength(0);
    }
  });

  it('accepts a long signed https invoice link (1,200 chars) that manual entry would cap', async () => {
    const longLink = `https://billing.example.com/invoice.pdf?sig=${'a'.repeat(1200 - 44)}`;
    expect(longLink).toHaveLength(1200);
    const { inserts } = mockContext({ role: 'admin' });
    const response = await importCsv(
      [
        'date,platform,transactionId,amount,currency,invoiceReference',
        `2026-11-10,meta,M-LONG-1,10,AUD,${longLink}`,
      ].join('\n')
    );
    expect(response.status).toBe(200);
    expect(inserts.map((row) => row.invoice_reference)).toEqual([longLink]);
  });

  it('refuses a javascript: link and an invoice link over 8,000 chars', async () => {
    const tooLong = `https://billing.example.com/?sig=${'a'.repeat(8000)}`;
    for (const invoice of ['javascript:alert(1)', tooLong]) {
      const { inserts } = mockContext({ role: 'admin' });
      const response = await importCsv(
        [
          'date,platform,transactionId,amount,currency,invoiceReference',
          `2026-11-10,meta,M-BAD-1,10,AUD,${invoice}`,
        ].join('\n')
      );
      expect(response.status).toBe(400);
      expect(inserts).toHaveLength(0);
    }
  });

  it('accepts an empty or http(s) invoice link', async () => {
    const { inserts } = mockContext({ role: 'admin' });
    const response = await importCsv(
      [
        'date,platform,transactionId,amount,currency,invoiceReference',
        '2026-11-10,meta,M-NEW-3,10,AUD,',
        '2026-11-11,meta,M-NEW-4,10,AUD,https://example.com/invoice.pdf',
      ].join('\n')
    );
    expect(response.status).toBe(200);
    expect(inserts.map((row) => row.invoice_reference)).toEqual([
      null,
      'https://example.com/invoice.pdf',
    ]);
  });

  it('fails closed with 500 when the grant lookup fails', async () => {
    const { inserts } = mockContext({ role: 'employee', grantError: true });
    const response = await importCsv(BOTH_PLATFORMS_CSV);
    expect(response.status).toBe(500);
    expect(inserts).toHaveLength(0);
    expect(console.error).toHaveBeenCalledWith('marketing_ad_spend_import_grants_lookup_failed', {
      code: 'XX000',
    });
  });
});

describe('adSpendNoSubmitAccessMessage', () => {
  it('joins several platform names and drops duplicates', () => {
    expect(adSpendNoSubmitAccessMessage(['LinkedIn Ads', 'TikTok Ads', 'TikTok Ads'])).toBe(
      "You don't have access to add LinkedIn Ads or TikTok Ads entries. Ask an admin to grant access."
    );
  });
});
