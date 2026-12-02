import { type Page, expect, test } from '@playwright/test';

const EMPLOYEE_ID = 'employee-lolita';

function seedSession(page: Page, role: 'employee' | 'super_admin') {
  return page.addInitScript((sessionRole) => {
    localStorage.setItem(
      'auth_user',
      JSON.stringify({
        id: sessionRole === 'employee' ? 'user-lolita' : 'super-admin-1',
        name: sessionRole === 'employee' ? 'Lolita Santos' : 'Super Admin',
        email: sessionRole === 'employee' ? 'employee@example.com' : 'super-admin@example.com',
        role: sessionRole,
        accountKind: 'workforce',
        isOnboardingComplete: true,
      })
    );
  }, role);
}

async function stubApis(page: Page) {
  const patches: Array<Record<string, unknown>> = [];
  let preferredName: string | null = null;

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();

    if (url.pathname === '/api/profile/preferred-name') {
      await route.fulfill({
        json: {
          data: { employeeId: EMPLOYEE_ID, firstName: 'Lolita', lastName: 'Santos', preferredName },
        },
      });
      return;
    }
    if (url.pathname === `/api/employees/${EMPLOYEE_ID}` && method === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      patches.push(body);
      preferredName = (body.preferred_name as string | null | undefined) ?? null;
      await route.fulfill({ json: { data: { id: EMPLOYEE_ID, preferred_name: preferredName } } });
      return;
    }
    if (url.pathname.endsWith('/notification-preferences')) {
      await route.fulfill({
        json: {
          data: {
            telegram: false,
            gmail: true,
            telegramUsername: null,
            telegramLinkedAt: null,
            telegramLinkPendingUntil: null,
            telegramLinkState: 'unlinked',
          },
        },
      });
      return;
    }
    if (url.pathname === '/api/directory') {
      await route.fulfill({
        json: {
          data: [
            {
              user_id: 'user-lolita',
              employee_id: EMPLOYEE_ID,
              avatar_url: null,
              full_name: 'Lolita Santos',
              first_name: 'Lolita',
              middle_name: null,
              last_name: 'Santos',
              preferred_name: null,
              role: 'employee',
              department_name: 'Operations',
              department_id: 'operations',
              division_name: 'SN International Group',
              division_id: 'sn',
              position: 'Associate',
              status: 'active',
              employment_type: 'regular',
              start_date: '2026-01-05',
              email: 'lolita@example.com',
            },
          ],
          metadata: {
            total: 1,
            active: 1,
            interns: 0,
            onLeave: 0,
            probation: 0,
            terminated: 0,
            availableRoles: ['employee'],
          },
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        },
      });
      return;
    }
    if (url.pathname === '/api/departments') {
      await route.fulfill({
        json: {
          data: [{ id: 'operations', name: 'Operations' }],
          pagination: { page: 1, pageSize: 200, total: 1, totalPages: 1 },
        },
      });
      return;
    }
    if (url.pathname === '/api/divisions') {
      await route.fulfill({
        json: {
          data: [{ id: 'sn', name: 'SN International Group' }],
          pagination: { page: 1, pageSize: 200, total: 1, totalPages: 1 },
        },
      });
      return;
    }
    if (url.pathname === '/api/notifications') {
      await route.fulfill({
        json: {
          data: [],
          unreadCount: 0,
          pagination: { page: 1, pageSize: 1, total: 0, totalPages: 0 },
        },
      });
      return;
    }
    await route.fulfill({ json: { data: [] } });
  });

  return { patches };
}

function trackErrors(page: Page) {
  const errors: Array<string> = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

test('employee sets and clears a preferred name in Settings', async ({ page }, testInfo) => {
  const errors = trackErrors(page);
  await seedSession(page, 'employee');
  const { patches } = await stubApis(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/settings', { waitUntil: 'networkidle' });

  const field = page.getByLabel('Preferred first name');
  await expect(field).toBeVisible();
  await expect(page.getByText('Shown as Lolita Santos')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save name' })).toBeDisabled();

  await field.fill('LJ');
  await expect(page.getByText('Shown as LJ Santos')).toBeVisible();
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByText('Preferred name saved')).toBeVisible();
  expect(patches).toEqual([{ preferred_name: 'LJ' }]);
  await expect(page.getByRole('button', { name: 'Use legal name' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('preferred-name-settings-desktop.png') });

  await page.getByRole('button', { name: 'Use legal name' }).click();
  await expect(page.getByText('Preferred name cleared')).toBeVisible();
  expect(patches.at(-1)).toEqual({ preferred_name: null });
  await expect(field).toHaveValue('');

  await page.setViewportSize({ width: 390, height: 844 });
  await field.fill('LJ');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  );
  await page.screenshot({ path: testInfo.outputPath('preferred-name-settings-mobile.png') });
  expect(errors).toEqual([]);
});

test('admin sets a preferred name from the Directory edit dialog', async ({ page }, testInfo) => {
  const errors = trackErrors(page);
  await seedSession(page, 'super_admin');
  const { patches } = await stubApis(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/admin/directory', { waitUntil: 'networkidle' });

  await page.getByRole('button', { name: 'Actions' }).first().click();
  await page.getByRole('menuitem', { name: 'Edit Employee Details' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Preferred Name (optional)').fill('LJ');
  await page.screenshot({ path: testInfo.outputPath('preferred-name-admin-dialog.png') });
  await dialog.getByRole('button', { name: /Save/ }).click();

  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toMatchObject({
    first_name: 'Lolita',
    last_name: 'Santos',
    preferred_name: 'LJ',
  });
  expect(errors).toEqual([]);
});
