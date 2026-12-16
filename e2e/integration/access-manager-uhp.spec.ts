import type { Page } from '@playwright/test';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { E2E_PASSWORD, expect, test } from '../fixtures';

/**
 * Real-stack check of the UHP access manager against local Supabase (no API stubs): an admin gives
 * a fictional employee two UHP modules in ONE save through the dialog, the employee then holds
 * exactly those modules, and the employee cannot call the admin API.
 *
 * Fixtures (created here with the service role, removed afterwards): one fictional employee,
 * Alex Rivera, with no grants. The sample admin is only the actor; its other data is never touched.
 *
 * Run: pnpm exec playwright test --config playwright.integration.config.ts
 * e2e/integration/access-manager-uhp.spec.ts (after pnpm supabase:start and pnpm e2e:seed).
 */
const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const RUN = Date.now().toString(36);
const EMAIL = `e2e-uhp-access-${RUN}@example.com`;
const ADMIN_EMAIL = 'admin@example.com';
// A persona's first call can compile a route on the dev server.
const REQUEST_TIMEOUT = 240_000;
const EMPTY_VERSION = 'd41d8cd98f00b204e9800998ecf8427e';

const ids = { employee: '', employeeRow: '', admin: '' };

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

async function activeModules(userId: string): Promise<string[]> {
  const { data, error } = await service
    .from('uhp_access_grants')
    .select('module')
    .eq('user_id', userId)
    .is('deleted_at', null);
  if (error) throw error;
  return (data ?? []).map((row) => row.module as string).sort();
}

test.describe('UHP access manager', { tag: '@real-stack' }, () => {
  test.setTimeout(300_000);

  // The employee is refused on purpose below.
  test.use({
    allowedResponses: [/^403 (GET|PUT) \/api\/uhp\/(access-grants|reminders)$/],
  });

  test.beforeAll(async () => {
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
        employee_number: `E2E-UHP-${RUN}`.toUpperCase(),
        first_name: 'Alex',
        last_name: 'Rivera',
        date_hired: '2026-01-05',
        employment_type: 'regular',
        work_arrangement: 'full_time',
        department: 'Operations',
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
      // their employee row); the admin's own audit rows are never touched.
      const { data: grants, error: grantsError } = await service
        .from('uhp_access_grants')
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
        'delete uhp grants',
        (await service.from('uhp_access_grants').delete().eq('user_id', ids.employee)).error
      );
      check(
        'delete employee row',
        (await service.from('employees').delete().eq('user_id', ids.employee)).error
      );
      check('delete user row', (await service.from('users').delete().eq('id', ids.employee)).error);
      check('delete auth user', (await service.auth.admin.deleteUser(ids.employee)).error);
    }
    expect(failures, 'UHP access manager fixture teardown').toEqual([]);
  });

  test('an admin grants two modules in one save; the employee then holds exactly those', async ({
    browser,
    page,
  }) => {
    await signIn(page, ADMIN_EMAIL);

    // The people view works under real auth and starts without the new person.
    const people = await page.request.get('/api/uhp/access-grants?view=people', {
      timeout: REQUEST_TIMEOUT,
    });
    expect(people.status(), await people.text()).toBe(200);
    const peopleBody = (await people.json()) as {
      data: { scopes: Array<{ id: string }>; people: Array<{ userId: string }> };
    };
    expect(peopleBody.data.scopes.map((scope) => scope.id)).toEqual([
      'client_tracker',
      'portal_reminders',
      'volume_points',
    ]);
    expect(peopleBody.data.people.some((entry) => entry.userId === ids.employee)).toBe(false);
    expect(await activeModules(ids.employee)).toEqual([]);

    // Through the UI: add the person, tick two modules, save once. The page is server-rendered, so
    // the button shows before React hydrates and an early click is dropped; the page's own data
    // fetch runs only after hydration, so wait for it, then click once.
    const hydrated = page.waitForResponse(
      (res) => res.url().includes('/api/uhp/reminders') && res.status() === 200,
      { timeout: 120_000 }
    );
    await page.goto('/uhp/reminders', { waitUntil: 'domcontentloaded' });
    await hydrated;
    await page.getByRole('button', { name: 'Manage access', exact: true }).click();
    const manager = page.getByRole('dialog', { name: 'Manage UHP access' });
    await expect(manager).toBeVisible();
    await manager.getByRole('button', { name: 'Choose' }).click();
    await manager.getByPlaceholder('Search by name, email, or position').fill(EMAIL);
    await manager.getByRole('button', { name: /Alex Rivera/ }).click();

    const row = page.getByRole('listitem').filter({ hasText: 'Alex Rivera' }).first();
    await expect(row.getByText('Pick at least one area')).toBeVisible();
    await row.getByRole('button', { name: /^areas for / }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Volume Points', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Outreach Tracker', exact: true }).click();
    await page.keyboard.press('Escape');

    const saved = page.waitForResponse(
      (response) =>
        response.url().includes('/api/uhp/access-grants') && response.request().method() === 'PUT'
    );
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    const response = await saved;
    expect(response.status(), await response.text()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({
      userId: ids.employee,
      expectedVersion: EMPTY_VERSION,
      scopes: ['client_tracker', 'volume_points'],
    });
    await expect(page.getByText('UHP access saved')).toBeVisible();

    // One save wrote exactly two active rows, and one summary audit row by the admin.
    expect(await activeModules(ids.employee)).toEqual(['client_tracker', 'volume_points']);
    const { data: audit, error: auditError } = await service
      .from('audit_logs')
      .select('performed_by')
      .eq('table_name', 'uhp_access_grants')
      .eq('action', 'set_uhp_access_grants')
      .eq('record_id', ids.employee);
    expect(auditError).toBeNull();
    expect(audit).toEqual([{ performed_by: ids.admin }]);

    // The admin's people view now lists the person with both modules.
    const after = await page.request.get('/api/uhp/access-grants?view=people');
    const afterBody = (await after.json()) as {
      data: { people: Array<{ userId: string; grants: Array<{ scopeId: string }> }> };
    };
    const listed = afterBody.data.people.find((entry) => entry.userId === ids.employee);
    expect(listed?.grants.map((grant) => grant.scopeId)).toEqual([
      'client_tracker',
      'volume_points',
    ]);

    // The employee, in their own session, holds those two modules and no other.
    const employeeContext = await browser.newContext();
    try {
      const employeePage = await employeeContext.newPage();
      await signIn(employeePage, EMAIL);
      const access = await employeePage.request.get('/api/uhp/access', {
        timeout: REQUEST_TIMEOUT,
      });
      expect(access.status(), await access.text()).toBe(200);
      const accessBody = (await access.json()) as {
        data: { grantedModules: string[]; isAdmin: boolean };
      };
      expect([...accessBody.data.grantedModules].sort()).toEqual([
        'client_tracker',
        'volume_points',
      ]);
      expect(accessBody.data.isAdmin).toBe(false);
      // A module that was not granted stays closed.
      const reminders = await employeePage.request.get('/api/uhp/reminders', {
        timeout: REQUEST_TIMEOUT,
      });
      expect(reminders.status()).toBe(403);

      // The admin API refuses the employee, and nothing is written.
      const put = await employeePage.request.put('/api/uhp/access-grants', {
        data: {
          userId: ids.employee,
          expectedVersion: 'f'.repeat(32),
          scopes: ['client_tracker', 'portal_reminders', 'volume_points'],
        },
        timeout: REQUEST_TIMEOUT,
      });
      expect(put.status()).toBe(403);
      expect(await put.json()).toEqual({ error: 'Forbidden' });
      const view = await employeePage.request.get('/api/uhp/access-grants?view=people', {
        timeout: REQUEST_TIMEOUT,
      });
      expect(view.status()).toBe(403);
      expect(await activeModules(ids.employee)).toEqual(['client_tracker', 'volume_points']);
    } finally {
      await employeeContext.close();
    }

    // Removing all access through the UI is one save with an empty set.
    const rehydrated = page.waitForResponse(
      (res) => res.url().includes('/api/uhp/reminders') && res.status() === 200,
      { timeout: 120_000 }
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await rehydrated;
    await page.getByRole('button', { name: 'Manage access', exact: true }).click();
    const reopened = page.getByRole('dialog', { name: 'Manage UHP access' });
    const listedRow = reopened.getByRole('listitem').filter({ hasText: 'Alex Rivera' }).first();
    await listedRow.getByRole('button', { name: 'Actions for Alex Rivera' }).click();
    await page.getByRole('menuitem', { name: 'Remove all access' }).click();
    const removed = page.waitForResponse(
      (res) => res.url().includes('/api/uhp/access-grants') && res.request().method() === 'PUT'
    );
    await page
      .getByRole('dialog', { name: 'Remove access?' })
      .getByRole('button', { name: 'Remove access' })
      .click();
    const removeResponse = await removed;
    expect(removeResponse.status(), await removeResponse.text()).toBe(200);
    expect(removeResponse.request().postDataJSON()).toMatchObject({
      userId: ids.employee,
      scopes: [],
    });
    await expect(page.getByText('UHP access removed')).toBeVisible();
    expect(await activeModules(ids.employee)).toEqual([]);
  });
});
