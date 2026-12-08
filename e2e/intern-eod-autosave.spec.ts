import { expect, test } from './fixtures';

test('associate can reopen and autosave a submitted EOD report', async ({
  page,
  loginAs,
  capture,
}) => {
  await loginAs('associate');

  const internshipId = '11111111-1111-4111-8111-111111111111';
  const logId = '22222222-2222-4222-8222-222222222222';
  const log = {
    id: logId,
    internship_id: internshipId,
    log_date: '2026-12-07',
    hours_worked: 4,
    tasks_completed: 'Updated onboarding guide',
    learnings: 'Review feedback tomorrow',
    challenges: 'Waiting for design input',
    project_entries: [
      {
        id: '33333333-3333-4333-8333-333333333333',
        projectFocus: 'Onboarding guide',
        challenge: 'Waiting for design input',
        actionTaken: 'Updated onboarding guide',
        outcome: 'Draft ready for review',
      },
    ],
    blockers: ['Waiting for design input'],
    next_steps: ['Review feedback tomorrow'],
    attachments: [],
    is_approved: false,
    approved_by: null,
    approved_at: null,
    supervisor_notes: null,
    created_at: '2026-12-07T09:00:00.000Z',
    updated_at: '2026-12-07T09:00:00.000Z',
    status: 'submitted',
  };
  let patchedLog = log;

  await page.route('**/api/internships?*', (route) =>
    route.fulfill({
      json: {
        data: [
          {
            id: internshipId,
            internshipId,
            employeeId: '44444444-4444-4444-8444-444444444444',
            status: 'active',
          },
        ],
        summary: null,
        pagination: { page: 1, pageSize: 1 },
      },
    })
  );
  await page.route(`**/api/internships/${internshipId}/logs`, async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { data: [patchedLog] } });
      return;
    }
    if (route.request().method() === 'PATCH') {
      const body = route.request().postData() ?? '';
      expect(body).toContain('Corrected onboarding guide update');
      const payloadMatch = body.match(/name="payload"\r\n\r\n([\s\S]*?)\r\n--/);
      if (payloadMatch?.[1]) {
        const payload = JSON.parse(payloadMatch[1]) as {
          projectEntries?: typeof log.project_entries;
        };
        patchedLog = {
          ...patchedLog,
          project_entries: payload.projectEntries ?? patchedLog.project_entries,
          updated_at: new Date().toISOString(),
        };
      }
      await route.fulfill({ json: { data: patchedLog } });
      return;
    }
    await route.continue();
  });

  await page.goto('/intern/reports', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Edit this day' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit this day' }).click();
  await expect(page.getByRole('heading', { name: 'Edit Daily Report' })).toBeVisible();

  const refreshed = page.waitForResponse(
    (response) =>
      response.url().includes(`/api/internships/${internshipId}/logs`) &&
      response.request().method() === 'GET'
  );
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes(`/api/internships/${internshipId}/logs`) &&
      response.request().method() === 'PATCH'
  );
  await page
    .getByPlaceholder('Describe the work you completed for this focus area')
    .fill('Corrected onboarding guide update');
  await saved;
  const refreshResponse = await refreshed;
  const refreshedLogs = (await refreshResponse.json()) as {
    data: Array<{ id: string; project_entries: Array<{ actionTaken: string }> }>;
  };

  expect(patchedLog.id).toBe(logId);
  expect(refreshedLogs.data[0]?.project_entries[0]?.actionTaken).toBe(
    'Corrected onboarding guide update'
  );
  await capture('intern-eod-submitted-edit');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('heading', { name: 'Edit Daily Report' })).toBeVisible();
  await capture('intern-eod-submitted-edit-mobile');
});
