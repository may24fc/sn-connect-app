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

const META = '00000000-0000-4000-8000-000000000001';
const TIKTOK = '00000000-0000-4000-8000-000000000006';
const PLATFORMS = [
  { id: META, name: 'Meta Ads', code: 'meta' },
  { id: TIKTOK, name: 'TikTok Ads', code: 'tiktok' },
];

type GrantRow = { platform_id: string; can_view_overview: boolean; can_submit: boolean };
type Filter = { column: string; value: unknown };

/** Minimal awaitable Supabase query builder that applies eq filters to in-memory rows. */
function table(rows: Array<Record<string, unknown>>) {
  const filters: Filter[] = [];
  const result = () => ({
    data: rows.filter((row) => filters.every((f) => row[f.column] === f.value)),
    error: null,
  });
  const builder = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      filters.push({ column, value });
      return builder;
    },
    is: () => builder,
    in: () => builder,
    gte: () => builder,
    lt: () => builder,
    order: () => builder,
    limit: () => builder,
    insert: () => builder,
    single: async () => ({ data: { id: 'entry-1' }, error: null }),
    maybeSingle: async () => ({ data: result().data[0] ?? null, error: null }),
    // biome-ignore lint/suspicious/noThenProperty: Supabase query builders are awaitable.
    then: (resolve: (value: ReturnType<typeof result>) => unknown) =>
      Promise.resolve(result()).then(resolve),
  };
  return builder;
}

function mockContext(options: {
  role: string;
  workspaceAccessLevel?: 'read' | 'write' | null;
  grants?: GrantRow[];
}) {
  const grants = (options.grants ?? []).map((grant) => ({ user_id: 'user-alex', ...grant }));
  const from = vi.fn((name: string) => {
    if (name === 'marketing_access_grants') return table(grants);
    if (name === 'marketing_entries') return table([]);
    throw new Error(`Unexpected table: ${name}`);
  });
  vi.mocked(getMarketingAuthedContext).mockResolvedValue({
    ok: true,
    user: { id: 'user-alex' },
    role: options.role,
    hasAccessGrant: true,
    workspaceAccessLevel: options.workspaceAccessLevel ?? null,
    supabaseAdmin: { from },
  } as never);
}

async function getPlatforms() {
  const response = await GET(
    new NextRequest('http://localhost/api/marketing/ad-spend?period=2026')
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    data: { platforms: Array<{ id: string; canSubmit: boolean }> };
  };
  return Object.fromEntries(body.data.platforms.map((p) => [p.id, p.canSubmit]));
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(ensureDefaultMarketingPlatforms).mockResolvedValue(PLATFORMS as never);
});

describe('GET /api/marketing/ad-spend canSubmit', () => {
  it('is true for every platform for an admin', async () => {
    mockContext({ role: 'admin' });
    expect(await getPlatforms()).toEqual({ [META]: true, [TIKTOK]: true });
  });

  it('is true for every platform with workspace write access', async () => {
    mockContext({ role: 'employee', workspaceAccessLevel: 'write' });
    expect(await getPlatforms()).toEqual({ [META]: true, [TIKTOK]: true });
  });

  it('follows can_submit on grants, and is false without a grant', async () => {
    mockContext({
      role: 'employee',
      grants: [
        { platform_id: META, can_view_overview: true, can_submit: true },
        { platform_id: TIKTOK, can_view_overview: true, can_submit: false },
      ],
    });
    expect(await getPlatforms()).toEqual({ [META]: true, [TIKTOK]: false });
  });

  it('is false for platforms with no grant row', async () => {
    mockContext({
      role: 'employee',
      workspaceAccessLevel: 'read',
      grants: [{ platform_id: META, can_view_overview: true, can_submit: true }],
    });
    expect(await getPlatforms()).toEqual({ [META]: true, [TIKTOK]: false });
  });
});

describe('POST /api/marketing/ad-spend submit access', () => {
  it('returns 403 with a message naming the platform when there is no submit grant', async () => {
    mockContext({
      role: 'employee',
      grants: [{ platform_id: TIKTOK, can_view_overview: true, can_submit: false }],
    });
    const response = await postEntry(TIKTOK);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "You don't have access to add TikTok Ads entries. Ask an admin to grant access.",
    });
  });

  it('creates the entry when the grant allows submit', async () => {
    mockContext({
      role: 'employee',
      grants: [{ platform_id: TIKTOK, can_view_overview: true, can_submit: true }],
    });
    const response = await postEntry(TIKTOK);
    expect(response.status).toBe(201);
  });
});

describe('POST /api/marketing/ad-spend/import submit access', () => {
  const csv = [
    'date,platform,transactionId,amount,currency',
    '2026-11-10,meta,M-1,10,AUD',
    '2026-11-11,tiktok,T-1,20,AUD',
  ].join('\n');

  it('names the platforms without submit access', async () => {
    mockContext({
      role: 'employee',
      grants: [{ platform_id: META, can_view_overview: true, can_submit: true }],
    });
    const response = await IMPORT_POST(
      new NextRequest('http://localhost/api/marketing/ad-spend/import', {
        method: 'POST',
        body: csv,
      })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "You don't have access to add TikTok Ads entries. Ask an admin to grant access.",
    });
  });

  it('allows workspace writers, matching the single-entry POST', async () => {
    mockContext({ role: 'employee', workspaceAccessLevel: 'write' });
    const response = await IMPORT_POST(
      new NextRequest('http://localhost/api/marketing/ad-spend/import', {
        method: 'POST',
        body: csv,
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { inserted: 2, duplicates: 0 } });
  });
});

describe('adSpendNoSubmitAccessMessage', () => {
  it('joins several platform names', () => {
    expect(adSpendNoSubmitAccessMessage(['LinkedIn Ads', 'TikTok Ads', 'TikTok Ads'])).toBe(
      "You don't have access to add LinkedIn Ads or TikTok Ads entries. Ask an admin to grant access."
    );
  });
});
