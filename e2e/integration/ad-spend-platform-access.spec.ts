import type { APIRequestContext, Page } from '@playwright/test';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { E2E_PASSWORD, expect, test } from '../fixtures';

/**
 * Real-stack check of Ad Spend per-platform access against local Supabase (no API stubs).
 *
 * Personas (fictional, created here with the service role and removed afterwards):
 * - `viewOnly`: an employee whose only marketing grant is can_view_overview on TikTok Ads.
 * - `sfoWriter`: a workspace account with SFO write access and no marketing grant.
 * - `metaSubmitter`: an employee with can_submit (and can_view_overview) on Meta Ads only.
 *
 * For each: GET /api/marketing/ad-spend returns the right canSubmit / canImport per platform,
 * POST answers 201 or the named 403, and a refused CSV import writes zero rows.
 *
 * Run: pnpm exec playwright test --config playwright.integration.config.ts
 * e2e/integration/ad-spend-platform-access.spec.ts (after pnpm supabase:start and pnpm e2e:seed).
 */
const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const PASSWORD = E2E_PASSWORD;
const RUN = Date.now().toString(36);
const TX_PREFIX = `E2E-ADS-${RUN}`;
// Matches the test budget below: a persona's first call can compile a route on the dev server.
const REQUEST_TIMEOUT = 240_000;

type Persona = 'viewOnly' | 'sfoWriter' | 'metaSubmitter';
const PERSONAS: Record<Persona, { email: string; fullName: string }> = {
  viewOnly: { email: `e2e-ads-view-${RUN}@example.com`, fullName: 'Alex Rivera' },
  sfoWriter: { email: `e2e-ads-sfo-${RUN}@example.com`, fullName: 'Jordan Blake' },
  metaSubmitter: { email: `e2e-ads-meta-${RUN}@example.com`, fullName: 'Casey Morgan' },
};
const userIds: Partial<Record<Persona, string>> = {};
const platformIds: { meta: string; tiktok: string } = { meta: '', tiktok: '' };

async function ensurePlatformIds() {
  // The app seeds these defaults on first use (ensureDefaultMarketingPlatforms); do the same.
  const { error: upsertError } = await service.from('marketing_platforms').upsert(
    [
      { name: 'Meta Ads', code: 'meta', is_active: true },
      { name: 'TikTok Ads', code: 'tiktok', is_active: true },
    ],
    { onConflict: 'code', ignoreDuplicates: true }
  );
  if (upsertError) throw upsertError;
  const { data, error } = await service
    .from('marketing_platforms')
    .select('id, code')
    .in('code', ['meta', 'tiktok'])
    .is('deleted_at', null);
  if (error) throw error;
  for (const row of data ?? []) {
    if (row.code === 'meta' || row.code === 'tiktok') platformIds[row.code] = row.id as string;
  }
  if (!platformIds.meta || !platformIds.tiktok) throw new Error('Meta/TikTok platforms missing');
}

async function createPersona(persona: Persona, kind: 'employee' | 'sfoWriter') {
  const { email, fullName } = PERSONAS[persona];
  const workspace = kind === 'sfoWriter';
  const { data, error } = await service.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    user_metadata: { full_name: fullName },
    app_metadata: workspace
      ? {
          provider: 'email',
          providers: ['email'],
          db_role: 'workspace_user',
          account_kind: 'workspace',
        }
      : { provider: 'email', providers: ['email'] },
  });
  if (error || !data.user) throw error ?? new Error('createUser returned no user');
  const id = data.user.id;
  userIds[persona] = id;
  const { error: userError } = await service.from('users').upsert(
    workspace
      ? {
          id,
          role: 'workspace_user',
          status: 'active',
          account_kind: 'workspace',
          account_purpose: 'E2E Ad Spend access check',
        }
      : { id, role: 'employee', status: 'active' }
  );
  if (userError) throw userError;
  if (workspace) {
    const { error: grantError } = await service
      .from('workspace_access_grants')
      .insert({ user_id: id, workspace: 'sfo', access_level: 'write' });
    if (grantError) throw grantError;
  }
  return id;
}

async function grantMarketing(
  userId: string,
  platformId: string,
  flags: { can_view_overview: boolean; can_submit: boolean }
) {
  const { error } = await service
    .from('marketing_access_grants')
    .insert({ user_id: userId, platform_id: platformId, ...flags });
  if (error) throw error;
}

async function signIn(page: Page, email: string) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const field = page.getByLabel('Email Address');
  await expect(async () => {
    if (!new URL(page.url()).pathname.startsWith('/login')) return;
    if (await field.isVisible()) {
      await field.fill(email);
      await page.locator('#password').fill(PASSWORD);
      await page.getByRole('button', { name: 'Sign in' }).click();
    }
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 });
  }).toPass({ timeout: 100_000 });
}

async function accessFlags(request: APIRequestContext) {
  const response = await request.get('/api/marketing/ad-spend?period=2026', {
    timeout: REQUEST_TIMEOUT,
  });
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as {
    data: { platforms: Array<{ code: string; canSubmit: boolean; canImport: boolean }> };
  };
  const byCode = new Map(body.data.platforms.map((platform) => [platform.code, platform]));
  const pick = (code: 'meta' | 'tiktok') => {
    const platform = byCode.get(code);
    if (!platform) throw new Error(`Platform ${code} missing from GET`);
    return { canSubmit: platform.canSubmit, canImport: platform.canImport };
  };
  return { meta: pick('meta'), tiktok: pick('tiktok') };
}

function postEntry(request: APIRequestContext, platformId: string, suffix: string) {
  return request.post('/api/marketing/ad-spend', {
    timeout: REQUEST_TIMEOUT,
    data: {
      platformId,
      entryDate: '2026-11-05',
      amount: 0.01,
      transactionId: `${TX_PREFIX}-${suffix}`,
      paymentMethod: 'E2E test',
      invoiceReference: 'https://example.com/e2e-invoice.pdf',
      invoiceFileName: 'e2e-invoice.pdf',
      currency: 'AUD',
    },
  });
}

function importCsv(request: APIRequestContext, rows: Array<{ code: string; suffix: string }>) {
  const lines = ['date,platform,transactionId,amount,currency'].concat(
    rows.map((row) => `2026-11-06,${row.code},${TX_PREFIX}-${row.suffix},0.01,AUD`)
  );
  return request.post('/api/marketing/ad-spend/import', {
    timeout: REQUEST_TIMEOUT,
    headers: { 'Content-Type': 'text/csv' },
    data: lines.join('\n'),
  });
}

async function countEntries(suffixPrefix: string) {
  const { count, error } = await service
    .from('marketing_entries')
    .select('id', { count: 'exact', head: true })
    .like('transaction_id', `${TX_PREFIX}-${suffixPrefix}%`);
  if (error) throw error;
  return count ?? 0;
}

const message = (names: string) =>
  `You don't have access to add ${names} entries. Ask an admin to grant access.`;

test.describe('Ad Spend per-platform access', { tag: '@real-stack' }, () => {
  // Each persona's first calls compile the ad-spend routes on the dev server; see
  // e2e/sfo-workspace-navigation.spec.ts for the same allowance.
  test.setTimeout(240_000);

  // The routes answer 403 on purpose in these checks.
  test.use({
    allowedResponses: [/^403 POST \/api\/marketing\/ad-spend(\/import)?$/],
  });

  test.beforeAll(async () => {
    await ensurePlatformIds();
    const viewOnly = await createPersona('viewOnly', 'employee');
    await grantMarketing(viewOnly, platformIds.tiktok, {
      can_view_overview: true,
      can_submit: false,
    });
    await createPersona('sfoWriter', 'sfoWriter');
    const metaSubmitter = await createPersona('metaSubmitter', 'employee');
    await grantMarketing(metaSubmitter, platformIds.meta, {
      can_view_overview: true,
      can_submit: true,
    });
  });

  test.afterAll(async () => {
    const ids = Object.values(userIds).filter((id): id is string => Boolean(id));
    const failures: string[] = [];
    const check = (step: string, error: { message: string } | null) => {
      if (error) failures.push(`${step}: ${error.message}`);
    };
    if (ids.length > 0) {
      // Only this run's entries: created by one of our personas AND carrying the run prefix.
      check(
        'delete entries',
        (
          await service
            .from('marketing_entries')
            .delete()
            .in('submitted_by', ids)
            .like('transaction_id', `${TX_PREFIX}-%`)
        ).error
      );

      // Campaigns the app created on a persona's behalf (ensureDefaultCampaignForPlatform):
      // delete one nobody else uses; otherwise keep it and clear the persona reference, which
      // would block deleteUser (created_by has no ON DELETE action).
      const { data: campaigns, error: campaignError } = await service
        .from('marketing_campaigns')
        .select('id')
        .in('created_by', ids);
      check('list campaigns', campaignError);
      for (const campaign of campaigns ?? []) {
        const { count, error: countError } = await service
          .from('marketing_entries')
          .select('id', { count: 'exact', head: true })
          .eq('campaign_id', campaign.id);
        check('count campaign entries', countError);
        if (countError) continue;
        check(
          'remove campaign',
          count === 0
            ? (await service.from('marketing_campaigns').delete().eq('id', campaign.id)).error
            : (
                await service
                  .from('marketing_campaigns')
                  .update({ created_by: null })
                  .eq('id', campaign.id)
              ).error
        );
      }
      // Default platforms seeded during a persona's request keep the platform, drop the reference.
      check(
        'clear platform creator',
        (
          await service
            .from('marketing_platforms')
            .update({ created_by: null })
            .in('created_by', ids)
        ).error
      );
    }
    for (const id of ids) {
      // audit_logs.performed_by has no ON DELETE action, so audit rows block deleteUser.
      check(
        'delete audit rows',
        (await service.from('audit_logs').delete().eq('performed_by', id)).error
      );
      check(
        'delete marketing grants',
        (await service.from('marketing_access_grants').delete().eq('user_id', id)).error
      );
      check(
        'delete workspace grants',
        (await service.from('workspace_access_grants').delete().eq('user_id', id)).error
      );
      check('delete user row', (await service.from('users').delete().eq('id', id)).error);
      check('delete auth user', (await service.auth.admin.deleteUser(id)).error);
    }
    expect(failures, 'Ad Spend fixture teardown').toEqual([]);
  });

  test('view-only employee cannot submit or import', async ({ page }) => {
    await signIn(page, PERSONAS.viewOnly.email);
    const none = { canSubmit: false, canImport: false };
    expect(await accessFlags(page.request)).toEqual({ meta: none, tiktok: none });

    const post = await postEntry(page.request, platformIds.tiktok, 'view-post');
    expect(post.status()).toBe(403);
    expect(await post.json()).toEqual({ error: message('TikTok Ads') });

    const imported = await importCsv(page.request, [{ code: 'tiktok', suffix: 'view-csv' }]);
    expect(imported.status()).toBe(403);
    expect(await imported.json()).toEqual({ error: message('TikTok Ads') });
    expect(await countEntries('view-')).toBe(0);
  });

  test('SFO workspace writer can submit but not import', async ({ page }) => {
    await signIn(page, PERSONAS.sfoWriter.email);
    const writer = { canSubmit: true, canImport: false };
    expect(await accessFlags(page.request)).toEqual({ meta: writer, tiktok: writer });

    const post = await postEntry(page.request, platformIds.tiktok, 'sfo-post');
    expect(post.status(), await post.text()).toBe(201);
    expect(await countEntries('sfo-post')).toBe(1);

    const imported = await importCsv(page.request, [
      { code: 'meta', suffix: 'sfo-csv-1' },
      { code: 'tiktok', suffix: 'sfo-csv-2' },
    ]);
    expect(imported.status()).toBe(403);
    expect(await imported.json()).toEqual({ error: message('Meta Ads or TikTok Ads') });
    expect(await countEntries('sfo-csv')).toBe(0);
  });

  test('a submit grant on one platform allows only that platform', async ({ page }) => {
    await signIn(page, PERSONAS.metaSubmitter.email);
    expect(await accessFlags(page.request)).toEqual({
      meta: { canSubmit: true, canImport: true },
      tiktok: { canSubmit: false, canImport: false },
    });

    const metaPost = await postEntry(page.request, platformIds.meta, 'meta-post');
    expect(metaPost.status(), await metaPost.text()).toBe(201);
    const tiktokPost = await postEntry(page.request, platformIds.tiktok, 'meta-tt-post');
    expect(tiktokPost.status()).toBe(403);
    expect(await tiktokPost.json()).toEqual({ error: message('TikTok Ads') });
    expect(await countEntries('meta-tt-post')).toBe(0);

    // A mixed CSV is refused whole: nothing is written, not even the Meta row.
    const mixed = await importCsv(page.request, [
      { code: 'meta', suffix: 'meta-mixed-1' },
      { code: 'tiktok', suffix: 'meta-mixed-2' },
    ]);
    expect(mixed.status()).toBe(403);
    expect(await mixed.json()).toEqual({ error: message('TikTok Ads') });
    expect(await countEntries('meta-mixed')).toBe(0);

    const metaOnly = await importCsv(page.request, [{ code: 'meta', suffix: 'meta-csv' }]);
    expect(metaOnly.status(), await metaOnly.text()).toBe(200);
    expect(await metaOnly.json()).toMatchObject({ data: { inserted: 1, duplicates: 0 } });
    expect(await countEntries('meta-csv')).toBe(1);
  });
});
