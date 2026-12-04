import { expect, test } from '../fixtures';

/**
 * Real-stack auth boundary: real Supabase sessions through middleware, the route
 * handler's role check, and the database. No API stubs are allowed in this folder.
 */

test.describe('auth boundary', { tag: '@real-stack' }, () => {
  // Intermittent Radix id hydration mismatch on the sidebar workspace switcher; deferred in
  // docs/features/e2e-validation/task-tracker.md. Remove once fixed.
  test.use({ allowedConsoleErrors: [/hydrated but some attributes[\s\S]*Current workspace/] });

  test('anonymous requests to an admin API are rejected', async ({ request }) => {
    const response = await request.get('/api/audit-logs?limit=1');
    expect(response.status()).toBe(401);
  });

  test('employee session is denied the admin audit log API', async ({ page, loginAs }) => {
    await loginAs('employee');
    const response = await page.request.get('/api/audit-logs?limit=1');
    expect(response.status()).toBe(403);
  });

  test('admin session loads the dashboard and reads the audit log API', async ({
    page,
    loginAs,
    capture,
  }) => {
    await loginAs('admin');
    await page.goto('/admin/dashboard', { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/admin\/dashboard/);
    await expect(page.getByRole('main')).toBeVisible();
    // Stat cards render "Loading..." until their real API reads finish.
    await expect(page.getByText('Loading...')).toHaveCount(0, { timeout: 60_000 });

    const response = await page.request.get('/api/audit-logs?limit=5');
    expect(response.status()).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ data: expect.any(Array) });
    await capture('admin-dashboard-real-stack');
  });
});
