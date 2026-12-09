import type { Page } from '@playwright/test';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { E2E_ACCOUNTS, expect, test } from '../fixtures';

/**
 * Real-stack check that a read-only UHP workspace user cannot write: the tracker hides create
 * and delete controls and disables inline edits, and the API refuses direct writes without
 * touching the database. A write-level workspace user and an admin keep their controls.
 *
 * Two read-only identities are used on purpose:
 * - `gated`: JWT metadata marks it a workspace account, so middleware rejects the write
 *   (403 "This workspace is read-only") before the route handler runs.
 * - `ungated`: same database role and grant but no workspace JWT metadata, so middleware lets
 *   the request through and only the route handler's `canWriteUhp` check stands in the way
 *   (403 "Forbidden"). This is the case that proves the handler guard.
 *
 * Run with `pnpm exec playwright test --config playwright.integration.config.ts
 * e2e/integration/uhp-read-only-writes.spec.ts` against local Supabase. No API stubs.
 */
const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const PASSWORD = process.env.E2E_SAMPLE_PASSWORD ?? 'password';
const RUN = Date.now().toString(36);
const CLIENT_NAME = `Zz E2E ReadOnly ${RUN}`;
const NEW_CLIENT_NAME = `Zz E2E Created ${RUN}`;
// Dev-only Radix generated-id hydration warning; see e2e/uhp-call-toggle.spec.ts.
const RADIX_ID_HYDRATION =
  /^A tree hydrated but some attributes(?![\s\S]*\n\s*[+-] {2,}(?!(?:id|aria-controls)="radix-)\S)[\s\S]*\n\s*[+-] {2,}(?:id|aria-controls)="radix-/;

type Persona = 'gatedRead' | 'ungatedRead' | 'write';
const EMAILS: Record<Persona, string> = {
  gatedRead: `e2e-uhp-ro-gated-${RUN}@example.com`,
  ungatedRead: `e2e-uhp-ro-ungated-${RUN}@example.com`,
  write: `e2e-uhp-rw-${RUN}@example.com`,
};
const userIds: Partial<Record<Persona, string>> = {};
let clientId = '';
let attachmentId = '';
// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

async function createWorkspaceUser(persona: Persona, level: 'read' | 'write', gated: boolean) {
  const email = EMAILS[persona];
  const { data, error } = await service.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    user_metadata: { full_name: `E2E UHP ${persona}` },
    app_metadata: gated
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
  const { error: userError } = await service.from('users').upsert({
    id,
    role: 'workspace_user',
    status: 'active',
    account_kind: 'workspace',
    account_purpose: 'E2E read-only UHP check',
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

async function readClient() {
  const { data, error } = await service
    .from('uhp_clients')
    .select('status, deleted_at, we_form')
    .eq('id', clientId)
    .single();
  if (error) throw error;
  return data as { status: string; deleted_at: string | null; we_form: boolean };
}

async function countRows(table: 'uhp_client_notes' | 'uhp_client_activities') {
  const { count, error } = await service
    .from(table)
    .select('id', { count: 'exact', head: true })
    .eq('client_id', clientId);
  if (error) throw error;
  return count ?? 0;
}

async function readAttachment() {
  const { data, error } = await service
    .from('uhp_client_attachments')
    .select('id, deleted_at')
    .eq('client_id', clientId);
  if (error) throw error;
  return data as Array<{ id: string; deleted_at: string | null }>;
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

test.describe('UHP read-only workspace writes', { tag: '@real-stack' }, () => {
  test.beforeAll(async () => {
    const { data, error } = await service
      .from('uhp_clients')
      .insert({
        name: CLIENT_NAME,
        status: 'Prospect',
        client_type: 'Client',
        interest_state: 'unknown',
        replied: false,
        called: false,
        we_form: false,
        we_call: false,
        email: `ro-${RUN}@example.com`,
      })
      .select('id')
      .single();
    if (error) throw error;
    clientId = data.id as string;
    const { data: attachment, error: attachmentError } = await service
      .from('uhp_client_attachments')
      .insert({
        client_id: clientId,
        storage_path: `e2e-read-only/${RUN}.png`,
        file_name: 'fixture.png',
        mime_type: 'image/png',
        file_size: PNG.length,
      })
      .select('id')
      .single();
    if (attachmentError) throw attachmentError;
    attachmentId = attachment.id as string;
    await createWorkspaceUser('gatedRead', 'read', true);
    await createWorkspaceUser('ungatedRead', 'read', false);
    await createWorkspaceUser('write', 'write', true);
  });

  test.afterAll(async () => {
    await service.from('uhp_client_notes').delete().eq('client_id', clientId);
    await service.from('uhp_client_activities').delete().eq('client_id', clientId);
    await service.from('uhp_client_attachments').delete().eq('client_id', clientId);
    await service.from('uhp_clients').delete().in('name', [CLIENT_NAME, NEW_CLIENT_NAME]);
    for (const id of Object.values(userIds)) {
      if (!id) continue;
      // audit_logs.performed_by has no ON DELETE action, so the write user's audit rows block deleteUser.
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
    test(`read-only user sees no create/delete controls and disabled edits (${viewport.name})`, async ({
      page,
      capture,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await signIn(page, EMAILS.gatedRead);
      await page.goto('/uhp/clients');

      const row = page.getByRole('row').filter({ hasText: CLIENT_NAME });
      await expect(row).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add client' })).toHaveCount(0);
      for (const label of ['Call', 'Replied', 'WE Form', 'WE Call']) {
        await expect(page.getByLabel(`${label}: ${CLIENT_NAME}`, { exact: true })).toBeDisabled();
      }
      await expect(page.getByLabel(`Interest: ${CLIENT_NAME}`, { exact: true })).toBeDisabled();
      await row.scrollIntoViewIfNeeded();
      await capture(`tracker-read-only-${viewport.name}`);

      await row.getByText(CLIENT_NAME).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText('Read-only view of the client')).toBeVisible();
      await expect(dialog.locator('#uhp-detail-status')).toBeDisabled();
      await expect(dialog.locator('#uhp-detail-client-type')).toBeDisabled();
      await expect(dialog.locator('#uhp-detail-interest')).toBeDisabled();
      await expect(dialog.getByPlaceholder(/Where you found the lead/)).toBeDisabled();
      for (const name of ['Log communication', 'Add note', 'Delete client']) {
        await expect(dialog.getByRole('button', { name })).toHaveCount(0);
      }
      await capture(`detail-read-only-${viewport.name}`);
    });
  }

  test('read-only user can still read through the API', async ({ page }) => {
    await signIn(page, EMAILS.ungatedRead);
    const list = await page.request.get('/api/uhp/clients');
    expect(list.status()).toBe(200);
    const detail = await page.request.get(`/api/uhp/clients/${clientId}`);
    expect(detail.status()).toBe(200);
  });

  test('handler guard: ungated read-only user gets 403 Forbidden and nothing is written', async ({
    page,
  }) => {
    await signIn(page, EMAILS.ungatedRead);
    const before = {
      client: await readClient(),
      notes: await countRows('uhp_client_notes'),
      activities: await countRows('uhp_client_activities'),
      attachments: await readAttachment(),
    };
    const screenshot = () => ({ file: { name: 'shot.png', mimeType: 'image/png', buffer: PNG } });

    const attempts = [
      page.request.post('/api/uhp/clients', { data: { name: NEW_CLIENT_NAME } }),
      page.request.patch(`/api/uhp/clients/${clientId}`, {
        data: { status: 'Client', weForm: true },
      }),
      page.request.post(`/api/uhp/clients/${clientId}/notes`, { data: { title: 'Nope' } }),
      page.request.post(`/api/uhp/clients/${clientId}/activities`, { data: { title: 'Nope' } }),
      page.request.delete(`/api/uhp/clients/${clientId}`),
      page.request.post(`/api/uhp/clients/${clientId}/attachments`, { multipart: screenshot() }),
      page.request.delete(`/api/uhp/clients/${clientId}/attachments/${attachmentId}`),
      page.request.post('/api/uhp/clients/extract-contact', { multipart: screenshot() }),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status()).toBe(403);
      expect(await response.json()).toEqual({ error: 'Forbidden' });
    }

    expect(await readClient()).toEqual(before.client);
    expect(await countRows('uhp_client_notes')).toBe(before.notes);
    expect(await countRows('uhp_client_activities')).toBe(before.activities);
    // The fixture attachment is still live and no screenshot row was added.
    expect(await readAttachment()).toEqual(before.attachments);
    expect(before.attachments).toEqual([{ id: attachmentId, deleted_at: null }]);
    expect(await countClientsNamed(NEW_CLIENT_NAME)).toBe(0);
  });

  test('workspace guard: gated read-only user is rejected by middleware and nothing is written', async ({
    page,
  }) => {
    await signIn(page, EMAILS.gatedRead);
    const before = await readClient();
    const attempts = [
      page.request.post('/api/uhp/clients', { data: { name: NEW_CLIENT_NAME } }),
      page.request.patch(`/api/uhp/clients/${clientId}`, { data: { status: 'Client' } }),
      page.request.post(`/api/uhp/clients/${clientId}/notes`, { data: { title: 'Nope' } }),
    ];
    for (const response of await Promise.all(attempts)) expect(response.status()).toBe(403);
    expect(await readClient()).toEqual(before);
    expect(await countClientsNamed(NEW_CLIENT_NAME)).toBe(0);
  });

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    test(`write-level workspace user keeps the controls (${viewport.name})`, async ({
      page,
      capture,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await signIn(page, EMAILS.write);
      await page.goto('/uhp/clients');
      const row = page.getByRole('row').filter({ hasText: CLIENT_NAME });
      await expect(row).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add client' })).toBeVisible();
      await expect(page.getByLabel(`Call: ${CLIENT_NAME}`, { exact: true })).toBeEnabled();
      await expect(page.getByLabel(`Interest: ${CLIENT_NAME}`, { exact: true })).toBeEnabled();
      await row.scrollIntoViewIfNeeded();
      await capture(`tracker-write-workspace-user-${viewport.name}`);

      await row.getByText(CLIENT_NAME).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.locator('#uhp-detail-status')).toBeEnabled();
      for (const name of ['Log communication', 'Add note', 'Delete client']) {
        await expect(dialog.getByRole('button', { name })).toBeVisible();
      }
      await capture(`detail-write-workspace-user-${viewport.name}`);
    });
  }

  test('write-level workspace user can write through the API', async ({ page }) => {
    await signIn(page, EMAILS.write);
    const note = await page.request.post(`/api/uhp/clients/${clientId}/notes`, {
      data: { title: 'Write-level note' },
    });
    expect(note.status()).toBe(201);
    expect(await countRows('uhp_client_notes')).toBe(1);
  });

  test('admin keeps Add client and the inline controls', async ({ page, loginAs }) => {
    await loginAs('admin');
    await page.goto('/uhp/clients');
    await expect(page.getByRole('row').filter({ hasText: CLIENT_NAME })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add client' })).toBeVisible();
    await expect(page.getByLabel(`Replied: ${CLIENT_NAME}`, { exact: true })).toBeEnabled();
    expect(E2E_ACCOUNTS.admin).toBe('admin@example.com');
  });
});
