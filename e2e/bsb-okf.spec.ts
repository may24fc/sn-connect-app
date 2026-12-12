import { expect, test } from './fixtures';

test.use({ allowedResponses: [/^502 POST \/api\/bsb\/sources$/] });

test.beforeEach(async ({ page }) => {
  await page.route('**/api/ai/unified-chat/conversations', (route) =>
    route.fulfill({ json: { data: [], ownerId: 'admin-1' } })
  );
  await page.addInitScript(() =>
    localStorage.setItem(
      'auth_user',
      JSON.stringify({
        id: 'admin-1',
        name: 'Super Admin',
        email: 'admin@test.com',
        role: 'super_admin',
        accountKind: 'workforce',
        isOnboardingComplete: true,
      })
    )
  );
  await page.route('**/api/bsb/sources**', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { data: [] } });
    return route.fulfill({
      status: 502,
      json: {
        error:
          'Google Doc cannot be imported. Share it with the BSB service account as Editor and try again.',
      },
    });
  });
});

test('approval register and unified BSB chat render on desktop and mobile', async ({
  page,
}, testInfo) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/super-admin/ai-knowledge');
    await expect(page.getByRole('region', { name: 'BSB Approval Register' })).toBeVisible();
    await expect(page.getByText('No source imported.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Import Doc' })).toBeDisabled();
    const docLink =
      'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-xy/edit';
    await page.getByLabel('Google Doc link or file ID').fill(docLink);
    const importRequest = page.waitForRequest(
      (request) => request.url().endsWith('/api/bsb/sources') && request.method() === 'POST'
    );
    await page.getByRole('button', { name: 'Import Doc' }).click();
    expect((await importRequest).postDataJSON()).toEqual({ source: docLink });
    await expect(
      page.getByRole('status').filter({ hasText: 'Share it with the BSB service account' })
    ).toBeVisible();
    await expect(page.getByLabel('Google Doc link or file ID')).toHaveValue(docLink);
    await page
      .getByRole('region', { name: 'BSB Approval Register' })
      .screenshot({ path: testInfo.outputPath(`bsb-register-${width}.png`) });
    await page.getByRole('link', { name: 'Open AI assistant' }).click();
    // The first client navigation to /ai-chat waits for next dev to compile the route (~15-25 s).
    await expect(page).toHaveURL(/\/ai-chat$/, { timeout: 60_000 });
    // Auto routing replaced the source selector (D20): there is nothing to pick.
    await expect(page.getByRole('combobox', { name: 'Choose AI sources' })).toHaveCount(0);
    await expect(page.getByLabel('Ask the AI assistant')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`bsb-${width}.png`) });
  }
  expect(pageErrors).toEqual([]);
});

test('non-admin unified chat does not offer Business Second Brain', async ({ page }, testInfo) => {
  test.setTimeout(120_000); // next dev compiles /dashboard on first visit
  await page.addInitScript(() =>
    localStorage.setItem(
      'auth_user',
      JSON.stringify({
        id: 'emp-1',
        name: 'Employee',
        email: 'employee@test.com',
        role: 'employee',
        accountKind: 'workforce',
        isOnboardingComplete: true,
      })
    )
  );
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/dashboard');
    await expect(page.getByRole('link', { name: 'Open AI assistant' })).toHaveCount(0);
    await page.goto('/ai-chat');
    await expect(page.getByRole('alert').filter({ hasText: 'super-admins only' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`bsb-employee-${width}.png`) });
  }
  expect(pageErrors).toEqual([]);
});

test('automatic draft review and intake issue stay visible on desktop and mobile', async ({ page }, testInfo) => {
  test.setTimeout(120_000); // Cold local dev builds can delay unrelated page resources.
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.route('**/api/bsb/sources**', async (route) => {
    if (route.request().method() === 'GET' && new URL(route.request().url()).searchParams.has('id'))
      return route.fulfill({ json: { data: { id: '11111111-1111-4111-8111-111111111111',
        facts: [{ id: 'F1', exactQuote: 'A source passage for review.' }] } } });
    if (route.request().method() === 'GET') return route.fulfill({ json: { data: [
      ...Array.from({ length: 11 }, (_, index) => ({
        id: index === 0 ? '11111111-1111-4111-8111-111111111111'
          : `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
        title: index === 0 ? 'Configured meeting note' : `Configured meeting note ${index + 1}`,
        drive_file_id: `configured-source-${index + 1}`, decision: 'draft' as const, import_source: 'auto' as const,
        classification: null, source_owner_email: 'owner@example.com', retention_rule: 'pending',
        retention_until: null, acl_checked_at: null, reviewer_id: null, expires_at: null, revoked_at: null,
      })),
    ], failures: [{ drive_file_id: 'invalid-doc-id', error_code: 'unsupported_content',
      last_seen_at: '2026-12-01T00:00:00Z' }] } });
    return route.fulfill({ status: 400, json: { error: 'Complete the source details' } });
  });
  await page.goto('/admin/ai-knowledge', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('region', { name: 'BSB Approval Register' })).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => {
    const managerBox = await page.getByTestId('ai-knowledge-manager').boundingBox();
    const registerBox = await page.getByRole('region', { name: 'BSB Approval Register' }).boundingBox();
    return Boolean(managerBox && registerBox && registerBox.y >= managerBox.y + managerBox.height);
  }, { timeout: 30_000 }).toBe(true);
  await expect(page.getByRole('button', { name: 'Re-import Configured meeting note', exact: true })).toBeVisible();
  await expect(page.getByText('1–10 of 11 sources')).toBeVisible();
  const register = page.getByRole('region', { name: 'BSB Approval Register' });
  await expect.poll(() => register.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.getByRole('button', { name: 'Next page' }).first().click();
  await expect(page.getByText('11–11 of 11 sources')).toBeVisible();
  await expect(page.getByText('Configured meeting note 11', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Previous page' }).first().click();
  await expect(page.getByText('(automatic import)').first()).toBeVisible();
  await expect(page.getByText('Docs needing intake attention (1)')).toBeVisible();
  await expect(page.getByText('Unsupported Doc length or structure')).toBeVisible();
  await page.getByRole('button', { name: 'Review' }).first().click();
  await expect(page.getByText('Read 1 imported passages')).toBeVisible();
  await page.getByRole('combobox', { name: 'Retention rule' }).click();
  await page.getByRole('option', { name: 'Never' }).click();
  await expect(page.getByLabel('Retention until (ISO date/time, if applicable)')).toHaveCount(0);
  await page.getByLabel('Classification').fill('Recording');
  await expect(page.getByText('Docs in the configured intake folders are automatically imported and approved', { exact: false })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('bsb-review-form-1440.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 900 });
  await expect.poll(() => register.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(page.getByRole('button', { name: 'Approve with OpenAI' })).toBeVisible();
  await expect(page.getByText('Docs needing intake attention (1)')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('bsb-review-form-390.png'), fullPage: true });
  const requestPromise = page.waitForRequest(
    (request) => request.url().endsWith('/api/bsb/sources') && request.method() === 'PATCH'
  );
  await page.getByRole('button', { name: 'Approve with OpenAI' }).click();
  const payload = (await requestPromise).postDataJSON();
  expect(payload).toMatchObject({ action: 'approve', processor: 'openai', retentionRule: 'never',
    classification: 'Recording' });
  expect(payload).not.toHaveProperty('allowedPrincipals');
  await expect(page.getByRole('status').filter({ hasText: 'Complete the source details' })).toBeVisible();
  await expect(page.getByText('draft', { exact: true }).first()).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('automatically approved source is labeled without a human reviewer', async ({ page }, testInfo) => {
  await page.route('**/api/bsb/sources**', (route) => route.fulfill({ json: { data: [{
    id: '11111111-1111-4111-8111-111111111111', title: 'Automatic meeting note',
    drive_file_id: 'configured-source', decision: 'approved', import_source: 'auto',
    approval_origin: 'auto', classification: 'Imported Google Doc', retention_rule: 'never',
    source_owner_email: 'owner@example.com', acl_checked_at: '2026-12-04T00:00:00Z',
    reviewer_id: null, expires_at: null, revoked_at: null,
  }], failures: [] } }));
  await page.goto('/super-admin/ai-knowledge');
  const register = page.getByRole('region', { name: 'BSB Approval Register' });
  await expect(register.getByText('Automatic folder policy')).toBeVisible();
  await expect(register.getByText('approved', { exact: true })).toBeVisible();
  await expect(register.getByRole('button', { name: 'Review' })).toHaveCount(0);
  await register.screenshot({ path: testInfo.outputPath('bsb-automatic-approval.png') });
});

test('a denied draft review does not show passages or approval controls', async ({
  page,
}, testInfo) => {
  await page.route('**/api/bsb/sources**', async (route) => {
    if (new URL(route.request().url()).searchParams.has('id'))
      return route.fulfill({ status: 404, json: { error: 'Source unavailable' } });
    return route.fulfill({
      json: {
        data: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            title: 'Restricted note',
            drive_file_id: 'configured-source',
            decision: 'draft',
            retention_rule: 'pending',
            source_owner_email: 'owner@example.com',
          },
        ],
      },
    });
  });
  await page.goto('/admin/ai-knowledge');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Source unavailable' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve with OpenAI' })).toHaveCount(0);
  await expect(page.getByText('Read 1 imported passages')).toHaveCount(0);
  await page
    .getByRole('region', { name: 'BSB Approval Register' })
    .screenshot({ path: testInfo.outputPath('bsb-review-denied.png') });
});
