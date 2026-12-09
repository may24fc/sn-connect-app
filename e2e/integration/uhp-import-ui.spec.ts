import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { expect, test } from '../fixtures';

/**
 * Real-stack access checks for the Outreach Tracker "Import contacts" dialog (`/uhp/clients`).
 * No `route()` stubs: middleware, the page's server-side `canWrite` flag, the route handlers
 * and RLS are all real.
 *
 * - A read-only workspace user sees neither Import contacts nor Add client, and the real check
 *   endpoint answers 403 (workspace middleware gate).
 * - A write-level workspace user sees Import contacts, the dialog opens with its drop zone, and
 *   the real check endpoint answers 200 without creating anything.
 *
 * The dialog behaviour itself (extraction, review grid, confirm, undo, conflicts) is covered
 * by the ui-mocked `e2e/uhp-import-ui.spec.ts`; the real check, commit and undo semantics by
 * `e2e/integration/uhp-contact-import.spec.ts`. Fixtures and users are removed afterwards.
 *
 * Run: `pnpm exec playwright test --config playwright.integration.config.ts
 * e2e/integration/uhp-import-ui.spec.ts` against local Supabase (`pnpm e2e:seed` first).
 */
const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
// Generated per run for the users this spec creates; no password is stored in the repo.
const PASSWORD = `e2e-${randomUUID()}`;
const RUN = randomUUID().slice(0, 8);
const SEED_NAME = `E2E ImportUI Seed ${RUN}`;
const PROBE_NAME = `E2E ImportUI Probe ${RUN}`;
const SHEET_NAMES = [`E2E Sheet Csv Ada ${RUN}`, `E2E Sheet Csv Bo ${RUN}`] as const;
// Dev-only Radix generated-id hydration warning; see e2e/uhp-call-toggle.spec.ts.
const RADIX_ID_HYDRATION =
  /^A tree hydrated but some attributes(?![\s\S]*\n\s*[+-] {2,}(?!(?:id|aria-controls)="radix-)\S)[\s\S]*\n\s*[+-] {2,}(?:id|aria-controls)="radix-/;

type Persona = 'readOnly' | 'write';
const EMAILS: Record<Persona, string> = {
  readOnly: `e2e-uhp-import-ro-${RUN}@example.com`,
  write: `e2e-uhp-import-rw-${RUN}@example.com`,
};
const userIds: Partial<Record<Persona, string>> = {};

async function createWorkspaceUser(persona: Persona, level: 'read' | 'write') {
  const { data, error } = await service.auth.admin.createUser({
    email: EMAILS[persona],
    password: PASSWORD,
    email_confirm: true,
    user_metadata: { full_name: `E2E UHP import ${persona}` },
    // JWT metadata marks a workspace account, as in uhp-read-only-writes.spec.ts.
    app_metadata: {
      provider: 'email',
      providers: ['email'],
      db_role: 'workspace_user',
      account_kind: 'workspace',
    },
  });
  if (error || !data.user) throw error ?? new Error('createUser returned no user');
  const id = data.user.id;
  userIds[persona] = id;
  const { error: userError } = await service.from('users').upsert({
    id,
    role: 'workspace_user',
    status: 'active',
    account_kind: 'workspace',
    account_purpose: 'E2E UHP import access check',
  });
  if (userError) throw userError;
  const { error: grantError } = await service
    .from('workspace_access_grants')
    .insert({ user_id: id, workspace: 'uhp', access_level: level });
  if (grantError) throw grantError;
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

async function countClientsNamed(name: string) {
  const { count, error } = await service
    .from('uhp_clients')
    .select('id', { count: 'exact', head: true })
    .eq('name', name);
  if (error) throw error;
  return count ?? 0;
}

test.use({ allowedConsoleErrors: [RADIX_ID_HYDRATION] });

test.describe('UHP import contacts access', { tag: '@real-stack' }, () => {
  test.beforeAll(async () => {
    const { error } = await service.from('uhp_clients').insert({
      name: SEED_NAME,
      status: 'Prospect',
      client_type: 'Client',
      interest_state: 'unknown',
      email: `e2e-importui-seed-${RUN}@example.com`,
    });
    if (error) throw error;
    await createWorkspaceUser('readOnly', 'read');
    await createWorkspaceUser('write', 'write');
  });

  test.afterAll(async () => {
    await service
      .from('uhp_clients')
      .delete()
      .in('name', [SEED_NAME, PROBE_NAME, ...SHEET_NAMES]);
    for (const id of Object.values(userIds)) {
      if (!id) continue;
      // audit_logs.performed_by has no ON DELETE action, so a user's audit rows block deleteUser.
      await service.from('audit_logs').delete().eq('performed_by', id);
      await service.from('workspace_access_grants').delete().eq('user_id', id);
      await service.from('users').delete().eq('id', id);
      await service.auth.admin.deleteUser(id);
    }
  });

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    test(`read-only workspace user does not see Import contacts (${viewport.name})`, async ({
      page,
      capture,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await signIn(page, EMAILS.readOnly);
      await page.goto('/uhp/clients');
      // The tracker itself loads (read access), so the missing button is not a failed page.
      await expect(page.getByPlaceholder('Search name, email, or phone')).toBeVisible();
      await expect(page.getByRole('row').filter({ hasText: SEED_NAME })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add client' })).toHaveCount(0);
      await expect(page.getByTestId('uhp-import-open')).toHaveCount(0);
      await expect(page.getByRole('button', { name: /import contacts/i })).toHaveCount(0);
      await capture(`tracker-read-only-no-import-${viewport.name}`);

      // The server agrees: the duplicate check is closed to read-only workspace users.
      const denied = await page.request.post('/api/uhp/clients/import/check', {
        data: { rows: [{ clientKey: 'ro-1', name: PROBE_NAME }] },
      });
      expect(denied.status()).toBe(403);
    });

    test(`write-level workspace user sees Import contacts and can open the dialog (${viewport.name})`, async ({
      page,
      capture,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await signIn(page, EMAILS.write);
      await page.goto('/uhp/clients');
      await expect(page.getByRole('row').filter({ hasText: SEED_NAME })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add client' })).toBeVisible();
      const open = page.getByTestId('uhp-import-open');
      await expect(open).toBeVisible();
      await expect(open).toBeEnabled();
      await capture(`tracker-write-import-button-${viewport.name}`);

      await open.click();
      const dialog = page.getByTestId('uhp-import-dialog');
      await expect(dialog).toBeVisible();
      await expect(page.getByTestId('uhp-import-dropzone')).toBeVisible();
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
      await capture(`import-dialog-empty-${viewport.name}`);

      // The real check endpoint accepts a write user and creates nothing.
      const checked = await page.request.post('/api/uhp/clients/import/check', {
        data: { rows: [{ clientKey: 'rw-1', name: PROBE_NAME }] },
      });
      expect(checked.status()).toBe(200);
      expect((await checked.json()).data).toEqual([
        { clientKey: 'rw-1', strength: null, matches: [], batchDuplicateOf: null },
      ]);
      expect(await countClientsNamed(PROBE_NAME)).toBe(0);

      // Nothing was added, so the dialog closes without a discard prompt.
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      // Focus goes back to the button that opened the dialog, not to the page body.
      await expect(open).toBeFocused();
    });
  }

  // ---- PR3: spreadsheet import, real parse-sheet / check / commit / undo -------------------------

  test('read-only workspace user gets 403 from parse-sheet and nothing is parsed or created', async ({
    page,
  }) => {
    await signIn(page, EMAILS.readOnly);
    await page.goto('/uhp/clients');
    const denied = await page.request.post('/api/uhp/clients/import/parse-sheet', {
      multipart: {
        file: {
          name: 'contacts.csv',
          mimeType: 'text/csv',
          buffer: Buffer.from(`Name\n${SHEET_NAMES[0]}\n`),
        },
      },
    });
    expect(denied.status()).toBe(403);
    expect(await denied.json()).toEqual({ error: 'Forbidden' });
    expect(await countClientsNamed(SHEET_NAMES[0])).toBe(0);
  });

  const sheetCases = [
    {
      kind: 'CSV' as const,
      file: 'contacts.csv',
      mimeType: 'text/csv',
      names: SHEET_NAMES,
      bytes: () =>
        Promise.resolve(
          Buffer.from(
            `Full Name,Mobile,Email,Notes\n${SHEET_NAMES[0]},0400 111 222,sheet-ada-${RUN}@example.com,vip\n${SHEET_NAMES[1]},,,\n`
          )
        ),
    },
  ];

  for (const scenario of sheetCases) {
    test(`a ${scenario.kind} file goes through parse-sheet, check, commit and undo for real`, async ({
      page,
      capture,
    }) => {
      test.slow();
      await page.setViewportSize({ width: 1440, height: 900 });
      await signIn(page, EMAILS.write);
      await page.goto('/uhp/clients');
      await expect(page.getByRole('row').filter({ hasText: SEED_NAME })).toBeVisible();
      await page.getByTestId('uhp-import-open').click();
      const dialog = page.getByTestId('uhp-import-dialog');
      await expect(dialog).toBeVisible();
      await dialog.getByRole('tab', { name: 'Spreadsheet', exact: true }).click();

      // Real staging upload, real parse-sheet. Observe both calls; nothing is stubbed.
      const stagingCall = page.waitForResponse(
        (res) => res.url().endsWith('/api/uploads/staging') && res.request().method() === 'POST'
      );
      const parseCall = page.waitForResponse(
        (res) =>
          res.url().endsWith('/api/uhp/clients/import/parse-sheet') &&
          res.request().method() === 'POST'
      );
      await dialog.locator('input[type="file"]').setInputFiles({
        name: scenario.file,
        mimeType: scenario.mimeType,
        buffer: await scenario.bytes(),
      });
      // The CSV stages under the uhp scope, and the issued key is the one parse-sheet accepts.
      const staging = await stagingCall;
      expect(staging.request().postDataJSON()).toMatchObject({ scope: 'uhp' });
      expect(staging.status()).toBe(200);
      const issued = ((await staging.json()) as { data: Array<{ path: string }> }).data;
      expect(issued).toHaveLength(1);
      expect(issued[0]?.path).toMatch(
        new RegExp(
          `^${userIds.write}/uhp/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-[A-Za-z0-9._-]+$`
        )
      );
      const parse = await parseCall;
      expect(parse.status()).toBe(200);
      const parsed = (await parse.json()) as { data: { rows: Array<unknown> } };
      expect(parsed.data.rows).toHaveLength(2);
      const rows = dialog.getByTestId('uhp-import-row');
      await expect(rows).toHaveCount(2, { timeout: 30_000 });
      await expect(dialog.getByTestId('uhp-import-sheet-status')).toContainText(
        'Ignored columns: Notes'
      );
      // Real duplicate check: no existing client has these names, so both default to Create.
      for (const name of scenario.names) {
        const row = rows.filter({ has: page.locator(`input[value="${name}"]`) });
        await expect(row).toHaveAttribute('data-check-state', 'checked', { timeout: 30_000 });
        await expect(row.getByTestId('uhp-import-row-action')).toContainText(/create/i);
      }
      await expect(dialog.getByTestId('uhp-import-row').locator('img')).toHaveCount(0);
      expect(await countClientsNamed(scenario.names[0])).toBe(0);
      await capture(`sheet-${scenario.kind.toLowerCase()}-review`);

      await dialog.getByTestId('uhp-import-confirm').click();
      const panel = page.getByTestId('uhp-import-result');
      await expect(panel).toHaveAttribute('data-outcome', 'saved', { timeout: 30_000 });
      await expect(
        panel.locator('dt', { hasText: /^Created$/ }).locator('xpath=following-sibling::dd')
      ).toHaveText('2');
      await capture(`sheet-${scenario.kind.toLowerCase()}-saved`);

      // The created rows carry the spreadsheet provenance and one shared batch.
      const { data: saved, error } = await service
        .from('uhp_clients')
        .select('name, phone, email, import_source, import_batch_id, deleted_at')
        .in('name', [...scenario.names]);
      if (error) throw error;
      expect(saved).toHaveLength(2);
      expect(saved?.every((row) => row.import_source === 'spreadsheet')).toBe(true);
      expect(saved?.every((row) => row.deleted_at === null)).toBe(true);
      expect(new Set(saved?.map((row) => row.import_batch_id)).size).toBe(1);
      expect(saved?.find((row) => row.name === scenario.names[0])?.phone).toMatch(/^0400 111 222$/);
      // The tracker behind the dialog shows the new clients.
      // The dialog marks the page behind it aria-hidden, so match the markup, not the role.
      await expect(page.locator('tbody tr').filter({ hasText: scenario.names[0] })).toBeVisible();

      await panel.getByTestId('uhp-import-undo').click();
      await expect(page.getByText('Removed 2 clients.', { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      const { data: after, error: afterError } = await service
        .from('uhp_clients')
        .select('name, deleted_at')
        .in('name', [...scenario.names]);
      if (afterError) throw afterError;
      expect(after?.every((row) => row.deleted_at !== null)).toBe(true);
      await capture(`sheet-${scenario.kind.toLowerCase()}-undone`);
    });
  }
});
