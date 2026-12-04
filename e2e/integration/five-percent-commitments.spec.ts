import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { E2E_ACCOUNTS, expect, test } from '../fixtures';

/**
 * Real-stack checks for 5% Reflection commitment tracking: the employee card and
 * PATCH route, owner-only enforcement, and the admin-only PDF report. No API stubs.
 * A fixture reflection in a far-future month (so it is the employee's latest) is
 * inserted with the local service-role client and removed afterwards.
 */
const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const MONTH_KEY = '2099-01';
// Three months back: inside the 12-month history and past its deadline (end of the next month).
const OVERDUE_MONTH_KEY = (() => {
  const date = new Date();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - 3);
  return date.toISOString().slice(0, 7);
})();

async function insertReflection(userId: string, monthKey: string): Promise<string> {
  await service
    .from('five_percent_reflections')
    .delete()
    .eq('user_id', userId)
    .eq('month_key', monthKey);
  const text = 'E2E fixture from e2e/integration/five-percent-commitments.spec.ts';
  const { data, error } = await service
    .from('five_percent_reflections')
    .insert({
      user_id: userId,
      month_key: monthKey,
      full_name: 'E2E Employee',
      department_role: 'Operations',
      work_feelings: text,
      work_headline: text,
      work_significance: text,
      work_rank: 7,
      work_action: 'Finish the onboarding checklist draft by Friday',
      family_feelings: text,
      family_headline: text,
      family_significance: text,
      family_rank: 8,
      family_action: 'Have Sunday dinner with my parents',
      personal_feelings: text,
      personal_headline: text,
      personal_significance: text,
      personal_rank: 6,
      personal_action: 'Run three times a week',
      deep_dive_parking_lot: text,
      exploration_topics: text,
    })
    .select('id')
    .single();
  if (error) throw error;
  return data.id as string;
}

async function findUserId(email: string): Promise<string> {
  const { data, error } = await service.auth.admin.listUsers({ perPage: 1000 });
  if (error) throw error;
  const user = data.users.find((candidate) => candidate.email === email);
  if (!user) throw new Error(`Seeded account ${email} not found; run \`pnpm e2e:seed\``);
  return user.id;
}

async function readCompletion(id: string) {
  const { data, error } = await service
    .from('five_percent_reflections')
    .select('work_action_completed_at, family_action_completed_at, updated_at')
    .eq('id', id)
    .single();
  if (error) throw error;
  return data as {
    work_action_completed_at: string | null;
    family_action_completed_at: string | null;
    updated_at: string;
  };
}

test.describe('5% Reflection commitments', { tag: '@real-stack' }, () => {
  test.use({ allowedConsoleErrors: [/hydrated but some attributes[\s\S]*Current workspace/] });

  let reflectionId = '';
  let employeeId = '';

  test.beforeAll(async () => {
    employeeId = await findUserId(E2E_ACCOUNTS.employee);
    reflectionId = await insertReflection(employeeId, MONTH_KEY);
  });

  test.afterAll(async () => {
    await service
      .from('five_percent_reflections')
      .delete()
      .eq('user_id', employeeId)
      .in('month_key', [MONTH_KEY, OVERDUE_MONTH_KEY]);
  });

  test('employee ticks a commitment off and it persists', async ({ page, loginAs, capture }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await loginAs('employee');
    const before = await readCompletion(reflectionId);

    await page.goto('/performance/self-evaluation?tab=five-percent&focus=commitments', {
      waitUntil: 'domcontentloaded',
    });
    const card = page.getByTestId('five-percent-commitments');
    // `next dev` compiles routes on demand and evicts idle ones, so the first load can be slow.
    await expect(card.getByText('From your January 2099 5% Reflection')).toBeVisible({
      timeout: 120_000,
    });
    await expect(card.getByText('0 of 3 done')).toBeVisible();
    const work = card.getByRole('checkbox', { name: 'Work' });

    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/performance/five-percent-reflections/commitments') &&
        response.request().method() === 'PATCH'
    );
    await work.click();
    expect((await saved).status()).toBe(200);
    await expect(card.getByText('1 of 3 done')).toBeVisible();

    const after = await readCompletion(reflectionId);
    expect(after.work_action_completed_at).not.toBeNull();
    // Ticking a box must not look like an edit to the reflection itself.
    expect(after.updated_at).toBe(before.updated_at);
    // The guide video must not open over the card when arriving from a reminder.
    await expect(page.getByRole('dialog', { name: '5% Reflection Video Guide' })).toBeHidden();
    await capture('commitments-employee-desktop');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(card.getByRole('checkbox', { name: 'Work' })).toBeChecked({ timeout: 60_000 });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(card).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    ).toBe(true);
    await capture('commitments-employee-mobile');

    const reopened = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/performance/five-percent-reflections/commitments') &&
        response.request().method() === 'PATCH'
    );
    await card.getByRole('checkbox', { name: 'Work' }).click();
    expect((await reopened).status()).toBe(200);
    expect((await readCompletion(reflectionId)).work_action_completed_at).toBeNull();
  });

  test("other users cannot tick someone else's commitment", async ({ page, loginAs }) => {
    test.setTimeout(240_000);
    for (const role of ['associate', 'admin'] as const) {
      await page.context().clearCookies();
      await loginAs(role);
      const response = await page.request.patch(
        '/api/performance/five-percent-reflections/commitments',
        { data: { reflectionId, area: 'family', completed: true } }
      );
      expect(response.status(), role).toBe(404);
    }
    expect((await readCompletion(reflectionId)).family_action_completed_at).toBeNull();
  });

  test('only performance admins can download the commitment report', async ({ page, loginAs }) => {
    test.setTimeout(240_000);
    const url = `/api/performance/five-percent-reflections/commitments/report?monthKey=${MONTH_KEY}`;

    await loginAs('employee');
    expect((await page.request.get(url)).status()).toBe(403);

    await page.context().clearCookies();
    await loginAs('admin');
    const response = await page.request.get(url);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toBe('application/pdf');
    expect((await response.body()).subarray(0, 4).toString()).toBe('%PDF');
  });

  test('admin review shows progress and downloads the report', async ({
    page,
    loginAs,
    capture,
  }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await loginAs('admin');
    await page.goto('/admin/performance/monthly-self-evaluations?tab=five-percent', {
      waitUntil: 'domcontentloaded',
    });

    await expect(page.getByRole('columnheader', { name: 'Commitments' })).toBeVisible({
      timeout: 60_000,
    });
    const reportButton = page.getByRole('button', { name: 'Commitment report' });
    await expect(reportButton).toBeEnabled();
    let filename = '';
    // `next dev` may still swap in freshly compiled chunks; retry a click that lands before hydration.
    await expect(async () => {
      const pending = page.waitForEvent('download', { timeout: 20_000 });
      await reportButton.click();
      filename = (await pending).suggestedFilename();
    }).toPass({ timeout: 120_000 });
    expect(filename).toMatch(/^5-percent-commitments-\d{4}-\d{2}\.pdf$/);
    await capture('commitments-admin-review');
  });

  test('employee archives an overdue commitment with a reason, then restores it', async ({
    page,
    loginAs,
    capture,
  }) => {
    test.setTimeout(240_000);
    const overdueId = await insertReflection(employeeId, OVERDUE_MONTH_KEY);
    const reason = 'My parents were travelling for the whole month.';
    const isPatch = (response: { url(): string; request(): { method(): string } }) =>
      response.url().endsWith('/api/performance/five-percent-reflections/commitments') &&
      response.request().method() === 'PATCH';

    await page.setViewportSize({ width: 1440, height: 1000 });
    await loginAs('employee');
    await page.goto('/performance/self-evaluation?tab=five-percent&focus=commitments', {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.getByText('3 commitments are past due.')).toBeVisible({ timeout: 120_000 });

    const familyRow = page.getByTestId(`commitment-${OVERDUE_MONTH_KEY}-family`);
    await familyRow.getByRole('button', { name: "Didn't finish" }).click();
    const dialog = page.getByRole('dialog', { name: "Why didn't this happen?" });
    await dialog.getByLabel('Reason').fill('busy');
    await dialog.getByRole('button', { name: 'Archive with reason' }).click();
    await expect(dialog.getByText('at least 10 characters')).toBeVisible();

    await dialog.getByLabel('Reason').fill(reason);
    const archived = page.waitForResponse(isPatch);
    await dialog.getByRole('button', { name: 'Archive with reason' }).click();
    expect((await archived).status()).toBe(200);
    await expect(page.getByText('2 commitments are past due.')).toBeVisible();
    await expect(familyRow).toBeHidden();

    await page.getByRole('button', { name: /Past commitments/ }).click();
    const entry = page.getByTestId(`archived-${OVERDUE_MONTH_KEY}-family`);
    await expect(entry.getByText(reason)).toBeVisible();
    const { data } = await service
      .from('five_percent_reflections')
      .select('family_action_missed_reason, family_action_archived_at')
      .eq('id', overdueId)
      .single();
    expect(data).toMatchObject({ family_action_missed_reason: reason });
    expect(data?.family_action_archived_at).not.toBeNull();
    await capture('commitments-archive');

    const restored = page.waitForResponse(isPatch);
    await entry.getByRole('button', { name: 'Restore' }).click();
    expect((await restored).status()).toBe(200);
    await expect(page.getByText('3 commitments are past due.')).toBeVisible();
  });
});
