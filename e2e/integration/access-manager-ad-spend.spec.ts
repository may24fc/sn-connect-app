import type { Page } from '@playwright/test';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { E2E_PASSWORD, expect, test } from '../fixtures';

/**
 * Real-stack check of the person-first Ad Spend access manager against local Supabase (no API
 * stubs): an admin gives a fictional employee two platforms in ONE save through the dialog, the
 * employee then sees exactly those platforms as submittable, and the employee cannot call the
 * admin API.
 *
 * Fixtures (created here with the service role, removed afterwards): one fictional employee,
 * Alex Rivera, with no grants. The sample admin is only the actor; its other data is never
 * touched.
 *
 * Run: pnpm exec playwright test --config playwright.integration.config.ts
 * e2e/integration/access-manager-ad-spend.spec.ts (after pnpm supabase:start and pnpm e2e:seed).
 */
const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const RUN = Date.now().toString(36);
const EMAIL = `e2e-access-${RUN}@example.com`;
const ADMIN_EMAIL = 'admin@example.com';
// A persona's first call can compile a route on the dev server.
const REQUEST_TIMEOUT = 240_000;
const EMPTY_VERSION = 'd41d8cd98f00b204e9800998ecf8427e';

const ids = { employee: '', employeeRow: '', admin: '', meta: '', tiktok: '' };

async function ensurePlatforms() {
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
    if (row.code === 'meta' || row.code === 'tiktok') ids[row.code] = row.id as string;
  }
  if (!ids.meta || !ids.tiktok) throw new Error('Meta/TikTok platforms missing');
}

async function signIn(page: Page, email: string) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const field = page.getByLabel('Email Address');
  await expect(async () => {
    if (!new URL(page.url()).pathname.startsWith('/login')) return;
    if (await field.isVisible()) {
      await field.fill(email);
      await page.locator('#password').fill(E2E_PASSWORD);
      await page.getByRole('button', { name: 'Sign in' }).click();
    }
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 });
  }).toPass({ timeout: 100_000 });
}

async function submittable(page: Page): Promise<Record<string, boolean>> {
  const response = await page.request.get('/api/marketing/ad-spend?period=2026', {
    timeout: REQUEST_TIMEOUT,
  });
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as {
    data: { platforms: Array<{ code: string; canSubmit: boolean }> };
  };
  return Object.fromEntries(body.data.platforms.map((p) => [p.code, p.canSubmit]));
}

async function activeGrants(userId: string) {
  const { data, error } = await service
    .from('marketing_access_grants')
    .select('id, platform_id, can_submit, can_view_overview')
    .eq('user_id', userId)
    .is('deleted_at', null);
  if (error) throw error;
  return data ?? [];
}

test.describe('Ad Spend access manager', { tag: '@real-stack' }, () => {
  test.setTimeout(300_000);

  // The employee is refused on purpose below.
  test.use({
    allowedResponses: [/^403 (GET|PUT) \/api\/marketing\/access-grants$/],
  });

  test.beforeAll(async () => {
    await ensurePlatforms();

    const { data: admin, error: adminError } = await service
      .from('employee_directory')
      .select('user_id')
      .eq('email', ADMIN_EMAIL)
      .single();
    if (adminError || !admin) throw adminError ?? new Error('sample admin not found');
    ids.admin = admin.user_id as string;

    const { data, error } = await service.auth.admin.createUser({
      email: EMAIL,
      password: E2E_PASSWORD,
      email_confirm: true,
      user_metadata: { full_name: 'Alex Rivera' },
      app_metadata: { provider: 'email', providers: ['email'] },
    });
    if (error || !data.user) throw error ?? new Error('createUser returned no user');
    ids.employee = data.user.id;
    const { error: userError } = await service
      .from('users')
      .upsert({ id: ids.employee, role: 'employee', status: 'active' });
    if (userError) throw userError;
    // The directory shows a person's name from their employee record.
    const { data: employee, error: employeeError } = await service
      .from('employees')
      .insert({
        user_id: ids.employee,
        employee_number: `E2E-ACC-${RUN}`.toUpperCase(),
        first_name: 'Alex',
        last_name: 'Rivera',
        date_hired: '2026-01-05',
        employment_type: 'regular',
        work_arrangement: 'full_time',
        department: 'Marketing',
      })
      .select('id')
      .single();
    if (employeeError || !employee) throw employeeError ?? new Error('employee insert failed');
    ids.employeeRow = employee.id as string;
  });

  test.afterAll(async () => {
    const failures: string[] = [];
    const check = (step: string, error: { message: string } | null) => {
      if (error) failures.push(`${step}: ${error.message}`);
    };
    if (ids.employee) {
      // Every audit row this run wrote is keyed to the persona (the person, their grant rows,
      // their employee row) or performed by them; the admin's own audit rows are never touched.
      const { data: grants, error: grantsError } = await service
        .from('marketing_access_grants')
        .select('id')
        .eq('user_id', ids.employee);
      check('list grants', grantsError);
      const recordIds = [
        ids.employee,
        ...(ids.employeeRow ? [ids.employeeRow] : []),
        ...(grants ?? []).map((row) => row.id as string),
      ];
      check(
        'delete record audit rows',
        (await service.from('audit_logs').delete().in('record_id', recordIds)).error
      );
      check(
        'delete persona audit rows',
        (await service.from('audit_logs').delete().eq('performed_by', ids.employee)).error
      );
      check(
        'delete marketing grants',
        (await service.from('marketing_access_grants').delete().eq('user_id', ids.employee)).error
      );
      check(
        'delete employee row',
        (await service.from('employees').delete().eq('user_id', ids.employee)).error
      );
      check('delete user row', (await service.from('users').delete().eq('id', ids.employee)).error);
      check('delete auth user', (await service.auth.admin.deleteUser(ids.employee)).error);
    }
    expect(failures, 'Access manager fixture teardown').toEqual([]);
  });

  test('an admin grants two platforms in one save; the employee can then submit on exactly those', async ({
    browser,
    page,
  }) => {
    await signIn(page, ADMIN_EMAIL);

    // The people view works under real auth and starts without the new person.
    const people = await page.request.get('/api/marketing/access-grants?view=people', {
      timeout: REQUEST_TIMEOUT,
    });
    expect(people.status(), await people.text()).toBe(200);
    const peopleBody = (await people.json()) as {
      data: { scopes: Array<{ id: string }>; people: Array<{ userId: string }> };
    };
    expect(peopleBody.data.scopes.map((scope) => scope.id)).toEqual(
      expect.arrayContaining([ids.meta, ids.tiktok])
    );
    expect(peopleBody.data.people.some((entry) => entry.userId === ids.employee)).toBe(false);
    expect(await activeGrants(ids.employee)).toEqual([]);

    // Through the UI: add the person, tick two platforms, save once.
    // The page is server-rendered, so "Grant Access" is visible before React hydrates, and a
    // click before hydration is dropped (measured: the dialog stays closed for 120 s). The
    // dashboard's own data fetch only runs after hydration, so wait for it, then click once.
    const hydrated = page.waitForResponse(
      (res) => res.url().includes('/api/marketing/ad-spend?period=') && res.status() === 200,
      { timeout: 120_000 }
    );
    await page.goto('/admin/marketing/ad-spend', { waitUntil: 'domcontentloaded' });
    await hydrated;
    await page.getByRole('button', { name: 'Grant Access' }).click();
    const manager = page.getByRole('dialog', { name: 'Manage ad spend access' });
    await expect(manager).toBeVisible();
    await manager.getByRole('button', { name: 'Choose' }).click();
    await manager.getByPlaceholder('Search by name, email, or position').fill(EMAIL);
    await manager.getByRole('button', { name: /Alex Rivera/ }).click();

    const row = page.getByRole('listitem').filter({ hasText: 'Alex Rivera' }).first();
    await expect(row.getByText('Pick at least one platform')).toBeVisible();
    await row.getByRole('button', { name: /^platforms for / }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Meta Ads', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'TikTok Ads', exact: true }).click();
    await page.keyboard.press('Escape');

    const saved = page.waitForResponse(
      (response) =>
        response.url().includes('/api/marketing/access-grants') &&
        response.request().method() === 'PUT'
    );
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    const response = await saved;
    expect(response.status(), await response.text()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({
      userId: ids.employee,
      expectedVersion: EMPTY_VERSION,
      grants: expect.arrayContaining([
        { platformId: ids.meta, canSubmit: true, canViewOverview: true },
        { platformId: ids.tiktok, canSubmit: true, canViewOverview: true },
      ]),
    });
    expect(response.request().postDataJSON().grants).toHaveLength(2);
    await expect(page.getByText('Ad spend access saved')).toBeVisible();

    // One save wrote exactly two active rows, and one summary audit row by the admin.
    const grants = await activeGrants(ids.employee);
    expect(grants.map((grant) => grant.platform_id).sort()).toEqual([ids.meta, ids.tiktok].sort());
    for (const grant of grants) {
      expect(grant.can_submit).toBe(true);
      expect(grant.can_view_overview).toBe(true);
    }
    const { data: audit, error: auditError } = await service
      .from('audit_logs')
      .select('performed_by')
      .eq('table_name', 'marketing_access_grants')
      .eq('action', 'set_marketing_access_grants')
      .eq('record_id', ids.employee);
    expect(auditError).toBeNull();
    expect(audit).toEqual([{ performed_by: ids.admin }]);

    // The admin's people view now lists the person with both platforms.
    const after = await page.request.get('/api/marketing/access-grants?view=people');
    const afterBody = (await after.json()) as {
      data: {
        people: Array<{ userId: string; grants: Array<{ scopeId: string; canSubmit: boolean }> }>;
      };
    };
    const listed = afterBody.data.people.find((entry) => entry.userId === ids.employee);
    expect(listed?.grants.map((grant) => grant.scopeId).sort()).toEqual(
      [ids.meta, ids.tiktok].sort()
    );

    // The employee, in their own session, can submit on those two platforms and no others.
    const employeeContext = await browser.newContext();
    try {
      const employeePage = await employeeContext.newPage();
      await signIn(employeePage, EMAIL);
      const flags = await submittable(employeePage);
      expect(flags.meta).toBe(true);
      expect(flags.tiktok).toBe(true);
      const others = Object.entries(flags).filter(([code]) => code !== 'meta' && code !== 'tiktok');
      expect(others.length).toBeGreaterThan(0);
      for (const [code, canSubmit] of others) {
        expect(canSubmit, `${code} must not be submittable`).toBe(false);
      }

      // The admin API refuses the employee, and nothing is written.
      const body = {
        userId: ids.employee,
        expectedVersion: 'f'.repeat(32),
        grants: [{ platformId: ids.meta, canSubmit: true, canViewOverview: true }],
      };
      const put = await employeePage.request.put('/api/marketing/access-grants', {
        data: body,
        timeout: REQUEST_TIMEOUT,
      });
      expect(put.status()).toBe(403);
      expect(await put.json()).toEqual({ error: 'Forbidden' });
      const view = await employeePage.request.get('/api/marketing/access-grants?view=people', {
        timeout: REQUEST_TIMEOUT,
      });
      expect(view.status()).toBe(403);
      expect((await activeGrants(ids.employee)).length).toBe(2);
    } finally {
      await employeeContext.close();
    }
  });
});
