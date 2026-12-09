import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * ui-mocked checks for the Outreach Tracker "Import contacts" dialog (`/uhp/clients`).
 *
 * Layer: `ui-mocked`. The route's server-side gate needs a real session, so the spec signs in
 * with a seeded account (`PLAYWRIGHT_MOCK_AUTH=false`, port 3004), but every import API is
 * stubbed with the PR1 response shapes (plan.md section 11, `app/api/uhp/clients/import/**`):
 * extract-contact, import/check, import (commit), import/[batchId] (undo), the screenshot
 * attachment upload and the upload-staging hand-off. This spec proves rendering and client
 * behaviour only. The real check, commit, undo and access semantics are proven by
 * `e2e/integration/uhp-contact-import.spec.ts` (API) and `e2e/integration/uhp-import-ui.spec.ts`
 * (access to the dialog).
 *
 * Run: `PLAYWRIGHT_MOCK_AUTH=false pnpm exec playwright test e2e/uhp-import-ui.spec.ts`
 * (after `pnpm e2e:seed`).
 */

// Dev-only Radix generated-id hydration warning; see e2e/uhp-call-toggle.spec.ts.
const RADIX_ID_HYDRATION =
  /^A tree hydrated but some attributes(?![\s\S]*\n\s*[+-] {2,}(?!(?:id|aria-controls)="radix-)\S)[\s\S]*\n\s*[+-] {2,}(?:id|aria-controls)="radix-/;
test.use({ allowedConsoleErrors: [RADIX_ID_HYDRATION] });

// 1x1 transparent PNG. The extractor is stubbed, so the pixels never matter.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

const STRONG = {
  id: randomUUID(),
  name: 'Mock Strong Match',
  email: 'mock.strong@example.com',
  phone: null as string | null,
};
const NAME_ONLY = {
  id: randomUUID(),
  name: 'Mock Name Only',
  email: null as string | null,
  phone: null as string | null,
};
const NEW_CONTACT = {
  name: 'Mock Brand New',
  phone: '0400 111 222',
  email: 'mock.new@example.com',
};
const FILL_PHONE = '0411 333 444';

const SHOTS = {
  isNew: 'shot-new.png',
  strong: 'shot-strong.png',
  nameOnly: 'shot-nameonly.png',
  rateLimited: 'shot-ratelimited.png',
  flaky: 'shot-flaky.png',
  discard: 'shot-discard.png',
  conflict: 'shot-conflict.png',
};

type Contact = { name: string | null; phone: string | null; email: string | null };
type Stub = () => { status: number; body: unknown };
type ExistingClient = { id: string; name: string; email: string | null; phone: string | null };

/** The extractor's success shape (route.ts): contact fields, channel and per-field confidence. */
const okContact =
  (contact: Contact): Stub =>
  () => ({
    status: 200,
    body: {
      data: {
        ...contact,
        channel: null,
        confidence: { name: 0.95, phone: 0.95, email: 0.95 },
      },
    },
  });

type CommitRow = {
  clientKey: string;
  action: 'create' | 'update' | 'skip';
  targetClientId?: string;
  confirmNameMatch?: boolean;
  name: string;
  email?: string | null;
  phone?: string | null;
};
type CommitBody = {
  batchId: string;
  importSource: string;
  defaults: Record<string, unknown>;
  rows: Array<CommitRow>;
};

type Harness = {
  extractCalls: Array<string>;
  checkBodies: Array<Array<{ clientKey: string; name: string }>>;
  commits: Array<CommitBody>;
  undoUrls: Array<string>;
  attachmentUploads: Array<string>;
  trackerClients: Array<ExistingClient>;
};

type HarnessOptions = {
  extract: Record<string, Stub>;
  /** Commit replies in order; the last one repeats. Defaults to a faithful happy-path reply. */
  commitReplies?: Array<(body: CommitBody) => { status: number; body: unknown }>;
};

const clientRow = (client: ExistingClient) => ({
  id: client.id,
  name: client.name,
  client_type: 'Client',
  status: 'Prospect',
  interest_state: 'unknown',
  interest_state_at: null,
  replied: false,
  replied_at: null,
  called: false,
  we_form: false,
  we_form_at: null,
  we_call: false,
  lead_owner: null,
  source_name: '24FC',
  source_url: null,
  email: client.email,
  phone: client.phone,
  migration_review_required: false,
  updated_at: '2026-12-09T01:00:00.000Z',
});

const pathIs = (pathname: string) => (url: URL) => url.pathname === pathname;

/** A faithful happy-path commit: creates and fills what the rows ask for, and updates the tracker. */
function applyCommit(
  harness: Harness,
  createdByBatch: Map<string, Array<ExistingClient>>,
  body: CommitBody
): { status: number; body: unknown } {
  const created: Array<{ clientKey: string; id: string }> = [];
  const updated: Array<{
    clientKey: string;
    id: string;
    filledFields: Array<'phone' | 'email'>;
    keptExisting: Array<'phone' | 'email'>;
  }> = [];
  const newClients: Array<ExistingClient> = [];
  for (const row of body.rows) {
    if (row.action === 'create') {
      const id = randomUUID();
      created.push({ clientKey: row.clientKey, id });
      newClients.push({ id, name: row.name, email: row.email ?? null, phone: row.phone ?? null });
    }
    if (row.action === 'update' && row.targetClientId) {
      updated.push({
        clientKey: row.clientKey,
        id: row.targetClientId,
        filledFields: ['phone'],
        keptExisting: [],
      });
      const target = harness.trackerClients.find((client) => client.id === row.targetClientId);
      if (target) target.phone = row.phone ?? null;
    }
  }
  createdByBatch.set(body.batchId, newClients);
  harness.trackerClients.unshift(...newClients);
  return {
    status: created.length ? 201 : 200,
    body: {
      data: {
        batchId: body.batchId,
        created,
        updated,
        unchanged: [],
        skipped: body.rows.filter((row) => row.action === 'skip').length,
        alreadyImported: [],
        conflicts: [],
        outreachLogged: true,
      },
    },
  };
}

/**
 * Registers the tracker and import stubs. The tracker list is stateful: a commit adds the
 * created clients and an undo removes them, so the table behind the dialog really refreshes.
 */
async function stubTracker(page: Page, options: HarnessOptions): Promise<Harness> {
  const harness: Harness = {
    extractCalls: [],
    checkBodies: [],
    commits: [],
    undoUrls: [],
    attachmentUploads: [],
    trackerClients: [{ ...STRONG }, { ...NAME_ONLY }],
  };
  const createdByBatch = new Map<string, Array<ExistingClient>>();

  const emptyCounts = { replied: 0, declined: 0, weForm: 0 };
  await page.route(
    (url) => url.pathname === '/api/uhp/clients',
    async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      return route.fulfill({
        json: {
          data: harness.trackerClients.map(clientRow),
          filterCounts: emptyCounts,
          sources: ['24FC'],
        },
      });
    }
  );
  await page.route(pathIs('/api/uhp/clients/metrics'), (route) =>
    route.fulfill({
      json: {
        data: {
          outreachAttempts: 0,
          replies: 0,
          clientsReachedOut: 0,
          repliedAfterOutreach: 0,
          reachedOutClientIds: [],
          repliedClientIds: [],
          activityReplyClientIds: [],
          responseRate: 0,
          interested: 0,
          declined: 0,
          wellnessEvaluationsScheduled: 0,
          callsScheduled: 0,
        },
      },
    })
  );

  // Upload hand-off: `stageFormDataFiles` asks for signed targets, then PUTs to Supabase Storage.
  await page.route(pathIs('/api/uploads/staging'), async (route) => {
    const { files } = route.request().postDataJSON() as { files: Array<{ name: string }> };
    await route.fulfill({
      json: {
        data: files.map((file, index) => ({ path: `stub/${index}-${file.name}`, token: 't' })),
      },
    });
  });
  await page.route(
    (url) => url.pathname.includes('/storage/v1/object/upload/sign/'),
    (route) =>
      route.fulfill({
        status: 200,
        headers: { 'access-control-allow-origin': '*' },
        json: { Key: 'upload-staging/stub' },
      })
  );

  await page.route(pathIs('/api/uhp/clients/extract-contact'), async (route) => {
    const body = route.request().postDataBuffer()?.toString('latin1') ?? '';
    const name = Object.keys(options.extract).find((candidate) => body.includes(candidate));
    const reply = name ? options.extract[name]?.() : undefined;
    if (name) harness.extractCalls.push(name);
    if (!reply) {
      await route.fulfill({ status: 400, json: { error: 'Spec has no stub for this screenshot' } });
      return;
    }
    await route.fulfill({ status: reply.status, json: reply.body });
  });

  // PR1 check shape: `{ data: [{ clientKey, strength, matches, batchDuplicateOf }] }`.
  await page.route(pathIs('/api/uhp/clients/import/check'), async (route) => {
    const { rows } = route.request().postDataJSON() as {
      rows: Array<{ clientKey: string; name: string }>;
    };
    harness.checkBodies.push(rows);
    const seen = new Map<string, string>();
    const data = rows.map((row) => {
      const known = [STRONG, NAME_ONLY].find((client) => client.name === row.name);
      const batchDuplicateOf = seen.get(row.name) ?? null;
      seen.set(row.name, seen.get(row.name) ?? row.clientKey);
      return {
        clientKey: row.clientKey,
        strength: known ? (known === STRONG ? 'strong' : 'name') : null,
        matches: known ? [{ ...known }] : [],
        batchDuplicateOf,
      };
    });
    await route.fulfill({ json: { data } });
  });

  // PR1 commit shape (plan.md 11.6): 201 / 207 / 200 with the `data` envelope.
  const replies = options.commitReplies ?? [];
  await page.route(pathIs('/api/uhp/clients/import'), async (route) => {
    const body = route.request().postDataJSON() as CommitBody;
    const custom = replies[Math.min(harness.commits.length, replies.length - 1)];
    harness.commits.push(body);
    const reply = custom ? custom(body) : applyCommit(harness, createdByBatch, body);
    await route.fulfill({ status: reply.status, json: reply.body });
  });

  // Screenshot attachment after commit: 201 with the attachment row (attachments/route.ts).
  await page.route(/\/api\/uhp\/clients\/[0-9a-f-]{36}\/attachments$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    harness.attachmentUploads.push(new URL(route.request().url()).pathname);
    return route.fulfill({
      status: 201,
      json: {
        data: {
          id: randomUUID(),
          activity_id: null,
          file_name: 'screenshot.png',
          mime_type: 'image/png',
          created_at: '2026-12-09T01:00:00.000Z',
          url: null,
        },
      },
    });
  });

  // PR1 undo shape (plan.md 11.7): `{ data: { deleted, kept } }`.
  await page.route(/\/api\/uhp\/clients\/import\/[0-9a-f-]{36}$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const batchId = new URL(route.request().url()).pathname.split('/').pop() ?? '';
    harness.undoUrls.push(batchId);
    const removed = createdByBatch.get(batchId) ?? [];
    const removedIds = new Set(removed.map((client) => client.id));
    harness.trackerClients = harness.trackerClients.filter((client) => !removedIds.has(client.id));
    await route.fulfill({ json: { data: { deleted: removed.length, kept: 0 } } });
  });

  return harness;
}

async function openDialog(page: Page) {
  await page.getByTestId('uhp-import-open').click();
  const dialog = page.getByTestId('uhp-import-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function upload(page: Page, names: Array<string>) {
  await page
    .getByTestId('uhp-import-dialog')
    .locator('input[type="file"]')
    .setInputFiles(names.map((name) => ({ name, mimeType: 'image/png', buffer: PNG })));
}

/** A grid row, found by the value in its Name input (extraction order is not guaranteed). */
const rowFor = (page: Page, name: string) =>
  page
    .getByTestId('uhp-import-dialog')
    .getByTestId('uhp-import-row')
    .filter({ has: page.locator(`input[value="${name}"]`) });

/** The result panel is a definition list: `<dt>Created</dt><dd>1</dd>`. */
async function expectCount(panel: Locator, label: string, count: number) {
  await expect(
    panel
      .locator('dt', { hasText: new RegExp(`^${label}$`) })
      .locator('xpath=following-sibling::dd'),
    `result panel should report ${count} ${label}`
  ).toHaveText(String(count));
}

/** Layout probe: a row is a side-by-side grid on desktop and stacked cards on mobile. */
async function fieldLayout(row: Locator) {
  const action = await row.getByTestId('uhp-import-row-action').boundingBox();
  const name = await row.getByRole('textbox').first().boundingBox();
  if (!(action && name)) throw new Error('Row controls are not laid out');
  return {
    sideBySide: name.x > action.x + action.width - 1 && Math.abs(name.y - action.y) < 24,
    stacked: name.y >= action.y + action.height - 1,
  };
}

const trackerRow = (page: Page, name: string) => page.locator('tbody tr').filter({ hasText: name });

const threeShots = {
  [SHOTS.isNew]: okContact(NEW_CONTACT),
  [SHOTS.strong]: okContact({ name: STRONG.name, phone: null, email: STRONG.email }),
  [SHOTS.nameOnly]: okContact({ name: NAME_ONLY.name, phone: FILL_PHONE, email: null }),
};

test.describe('UHP import contacts dialog (ui-mocked)', () => {
  test.beforeEach(async ({ loginAs, page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginAs('admin');
  });

  test('three screenshots: defaults, switch to Update existing, confirm, result panel, undo', async ({
    page,
    capture,
  }) => {
    test.slow();
    const harness = await stubTracker(page, { extract: threeShots });
    await page.goto('/uhp/clients');
    await expect(trackerRow(page, STRONG.name)).toHaveCount(1);
    await expect(trackerRow(page, NEW_CONTACT.name)).toHaveCount(0);

    const dialog = await openDialog(page);
    await expect(page.getByTestId('uhp-import-dropzone')).toBeVisible();
    await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();

    await upload(page, [SHOTS.isNew, SHOTS.strong, SHOTS.nameOnly]);
    await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(3);
    expect(harness.extractCalls.sort()).toEqual([SHOTS.isNew, SHOTS.nameOnly, SHOTS.strong].sort());

    const newRow = rowFor(page, NEW_CONTACT.name);
    const strongRow = rowFor(page, STRONG.name);
    const nameOnlyRow = rowFor(page, NAME_ONLY.name);
    // Defaults: a clean row is created; a strong match and a name-only match are skipped.
    await expect(newRow.getByTestId('uhp-import-row-action')).toContainText(/create/i);
    await expect(strongRow.getByTestId('uhp-import-row-action')).toContainText(/skip/i);
    await expect(nameOnlyRow.getByTestId('uhp-import-row-action')).toContainText(/skip/i);
    await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();
    expect(harness.checkBodies.length).toBeGreaterThan(0);
    // Desktop: one row is a side-by-side grid.
    expect(await fieldLayout(newRow)).toMatchObject({ sideBySide: true });
    await capture('import-review-desktop');

    // Name-only offers Skip / Update existing / Add as new; strong offers no way to duplicate.
    await nameOnlyRow.getByTestId('uhp-import-row-action').click();
    for (const option of [/^skip/i, /update existing/i, /add as new/i]) {
      await expect(page.getByRole('option', { name: option })).toBeVisible();
    }
    await page.getByRole('option', { name: /update existing/i }).click();
    await expect(nameOnlyRow.getByTestId('uhp-import-row-action')).toContainText(/update/i);
    await strongRow.getByTestId('uhp-import-row-action').click();
    await expect(page.getByRole('option', { name: /add as new/i })).toHaveCount(0);
    await expect(page.getByRole('option', { name: /^create/i })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();

    await dialog.getByTestId('uhp-import-confirm').click();
    const panel = page.getByTestId('uhp-import-result');
    await expect(panel).toBeVisible();
    await expectCount(panel, 'Created', 1);
    await expectCount(panel, 'Updated', 1);
    await expectCount(panel, 'Skipped', 1);
    await expectCount(panel, 'Conflicts', 0);
    await expect(panel).toHaveAttribute('data-outcome', 'saved');
    await expect(panel.getByRole('heading')).toHaveText('Import saved');

    // The commit carried every row with its action, one batch id and the screenshot source.
    expect(harness.commits).toHaveLength(1);
    const commit = harness.commits[0] as CommitBody;
    expect(commit.importSource).toBe('screenshot');
    expect(commit.batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(commit.defaults).toMatchObject({
      status: 'Prospect',
      sourceName: '24FC',
      logInitialOutreach: true,
    });
    const byName = (name: string) => commit.rows.find((row) => row.name === name);
    expect(byName(NEW_CONTACT.name)).toMatchObject({ action: 'create', email: NEW_CONTACT.email });
    expect(byName(STRONG.name)).toMatchObject({ action: 'skip' });
    expect(byName(NAME_ONLY.name)).toMatchObject({
      action: 'update',
      targetClientId: NAME_ONLY.id,
    });
    // Screenshots follow for the created and the updated client only, never the skipped one.
    await expect.poll(() => harness.attachmentUploads.length).toBe(2);
    expect(harness.attachmentUploads.join()).toContain(NAME_ONLY.id);
    expect(harness.attachmentUploads.join()).not.toContain(STRONG.id);

    // The tracker behind the dialog refreshed: new client in, filled phone shown.
    await expect(trackerRow(page, NEW_CONTACT.name)).toHaveCount(1);
    await expect(trackerRow(page, NAME_ONLY.name)).toContainText(FILL_PHONE);
    await capture('import-result-desktop');

    await panel.getByTestId('uhp-import-undo').click();
    await expect(page.getByText('Removed 1 client.', { exact: true })).toBeVisible();
    await expect(page.getByTestId('uhp-import-undo')).toHaveCount(0);
    expect(harness.undoUrls).toEqual([commit.batchId]);
    await expect(trackerRow(page, NEW_CONTACT.name)).toHaveCount(0);
    await expect(trackerRow(page, NAME_ONLY.name)).toHaveCount(1);
    await capture('import-undone-desktop');
  });

  test('a commit conflict keeps the row with its reason, and re-confirms with the same batch', async ({
    page,
    capture,
  }) => {
    const conflictContact = { name: 'Mock Raced Contact', phone: null, email: 'raced@example.com' };
    const harness = await stubTracker(page, {
      extract: { [SHOTS.conflict]: okContact(conflictContact) },
      commitReplies: [
        // Someone saved the same email between the check and the commit.
        (body) => ({
          status: 207,
          body: {
            data: {
              batchId: body.batchId,
              created: [],
              updated: [],
              unchanged: [],
              skipped: 0,
              alreadyImported: [],
              conflicts: [
                {
                  clientKey: body.rows[0]?.clientKey,
                  reason: 'existing_match',
                  matches: [{ ...STRONG }],
                },
              ],
              outreachLogged: true,
            },
          },
        }),
        (body) => ({
          status: 200,
          body: {
            data: {
              batchId: body.batchId,
              created: [],
              updated: [],
              unchanged: [],
              skipped: 1,
              alreadyImported: [],
              conflicts: [],
              outreachLogged: true,
            },
          },
        }),
      ],
    });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    await upload(page, [SHOTS.conflict]);
    const row = rowFor(page, conflictContact.name);
    await expect(row).toBeVisible();
    await expect(row.getByTestId('uhp-import-row-action')).toContainText(/create/i);
    await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();

    await dialog.getByTestId('uhp-import-confirm').click();
    await expect.poll(() => harness.commits.length).toBe(1);
    // The conflicted row stays in the grid, with a plain-words reason.
    await expect(row).toBeVisible();
    await expect(row).toContainText(/already|existing|match|duplicate/i);
    // Conflict only: nothing was written, so the panel must not claim a save.
    const panel = page.getByTestId('uhp-import-result');
    await expect(panel).toHaveAttribute('data-outcome', 'attention');
    await expect(panel.getByRole('heading')).toHaveText('Nothing saved yet');
    await expectCount(panel, 'Conflicts', 1);
    await capture('import-conflict-desktop');

    // Fix it (skip) and confirm again: same batch id, and the row leaves the grid.
    await row.getByTestId('uhp-import-row-action').click();
    await page.getByRole('option', { name: /^skip/i }).click();
    await dialog.getByTestId('uhp-import-confirm').click();
    await expect.poll(() => harness.commits.length).toBe(2);
    expect(harness.commits[1]?.batchId).toBe(harness.commits[0]?.batchId);
    expect(harness.commits[1]?.rows[0]).toMatchObject({ action: 'skip' });
    await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
    // The fix-up only skipped a row: still nothing saved, but no longer a conflict.
    await expect(panel).toHaveAttribute('data-outcome', 'none');
    await expect(panel.getByRole('heading')).toHaveText('No clients changed');
    await capture('import-conflict-resolved-desktop');
  });

  test.describe('failed extraction', () => {
    // The 502 is a stubbed extractor failure that the dialog must survive.
    test.use({ allowedResponses: [/^502 POST \/api\/uhp\/clients\/extract-contact$/] });

    test('shows the 429 message and offers a Retry that recovers from a 502', async ({
      page,
      capture,
    }) => {
      let flakyCalls = 0;
      await stubTracker(page, {
        extract: {
          // rate-limit.ts: tooManyRequestsResponse.
          [SHOTS.rateLimited]: () => ({
            status: 429,
            body: { error: 'Too many requests. Please try again in 7 minutes.' },
          }),
          [SHOTS.flaky]: () => {
            flakyCalls += 1;
            return flakyCalls === 1
              ? {
                  status: 502,
                  body: { error: 'Could not read the screenshot. Enter the details manually.' },
                }
              : okContact({ name: 'Mock Retried Contact', phone: null, email: null })();
          },
        },
      });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.rateLimited, SHOTS.flaky]);

      const status = (name: string) =>
        dialog.getByTestId('uhp-import-file-status').filter({ hasText: name });
      await expect(status(SHOTS.rateLimited)).toContainText('try again in 7 minutes');
      await expect(status(SHOTS.flaky)).toContainText(/could not read the screenshot/i);
      const retry = status(SHOTS.flaky).getByRole('button', { name: /retry/i });
      await expect(retry).toBeVisible();
      // Both Retry buttons are fully visible, and the file list does not scroll internally.
      const retryAll = dialog.getByRole('button', { name: /^retry/i });
      await expect(retryAll).toHaveCount(2);
      for (const button of await retryAll.all()) await expect(button).toBeInViewport({ ratio: 1 });
      const list = dialog.getByRole('list', { name: 'Screenshots' });
      expect(await list.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
      await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();
      await capture('import-extraction-errors');

      await retry.click();
      await expect(rowFor(page, 'Mock Retried Contact')).toBeVisible();
      expect(flakyCalls).toBe(2);
      await expect(status(SHOTS.rateLimited)).toContainText('try again in 7 minutes');
    });
  });

  test('closing with unconfirmed rows asks before discarding them', async ({ page, capture }) => {
    const harness = await stubTracker(page, {
      extract: { [SHOTS.discard]: okContact({ name: 'Mock Discarded', phone: null, email: null }) },
    });
    await page.goto('/uhp/clients');

    // An empty dialog closes without asking.
    const dialog = await openDialog(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await openDialog(page);
    await upload(page, [SHOTS.discard]);
    await expect(rowFor(page, 'Mock Discarded')).toBeVisible();
    const confirmation = () =>
      page
        .getByRole('alertdialog')
        .or(page.getByRole('dialog').filter({ hasText: /discard/i }))
        .last();

    // Escape asks first; keeping the rows leaves the dialog and the row in place.
    await page.keyboard.press('Escape');
    await expect(confirmation()).toBeVisible();
    await capture('import-discard-confirmation');
    await confirmation().getByRole('button', { name: 'Keep reviewing', exact: true }).click();
    await expect(page.getByTestId('uhp-import-dialog')).toBeVisible();
    await expect(rowFor(page, 'Mock Discarded')).toBeVisible();

    // Confirming the discard closes the dialog, and nothing was committed.
    await page.keyboard.press('Escape');
    await expect(confirmation()).toBeVisible();
    await confirmation().getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(page.getByTestId('uhp-import-dialog')).toHaveCount(0);
    expect(harness.commits).toEqual([]);
  });

  test('footer label follows the rows, and the Screenshot column header is not clipped', async ({
    page,
    capture,
  }) => {
    await stubTracker(page, { extract: threeShots });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    const confirm = dialog.getByTestId('uhp-import-confirm');
    // No rows yet: a neutral label, disabled.
    await expect(confirm).toHaveText('Import contacts');
    await expect(confirm).toBeDisabled();

    // Only skip rows (strong and name-only default to Skip): the label says what Confirm does.
    await upload(page, [SHOTS.strong, SHOTS.nameOnly]);
    await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
    await expect(rowFor(page, STRONG.name).getByTestId('uhp-import-row-action')).toContainText(
      /skip/i
    );
    await expect(rowFor(page, NAME_ONLY.name).getByTestId('uhp-import-row-action')).toContainText(
      /skip/i
    );
    await expect(confirm).toHaveText('Skip 2 contacts');
    await expect(confirm).toBeEnabled();

    // Adding a clean row switches back to an import count.
    await upload(page, [SHOTS.isNew]);
    await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(3);
    await expect(confirm).toHaveText('Import 1 contact');

    // 1440px: the last header cell sits fully inside the grid and its text is not cut off.
    const header = dialog.getByText('Screenshot', { exact: true });
    await expect(header).toBeVisible();
    const box = await header.boundingBox();
    const parentBox = await header.locator('..').boundingBox();
    if (!(box && parentBox)) throw new Error('Header geometry unavailable');
    expect(box.x + box.width).toBeLessThanOrEqual(parentBox.x + parentBox.width + 0.5);
    expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await capture('import-footer-and-header-desktop');
  });

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    test(`focus returns to Import contacts after Escape, Close and Discard (${viewport.name})`, async ({
      page,
    }) => {
      await stubTracker(page, {
        extract: { [SHOTS.discard]: okContact({ name: 'Mock Focus', phone: null, email: null }) },
      });
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/uhp/clients');
      const open = page.getByTestId('uhp-import-open');
      const dialog = page.getByTestId('uhp-import-dialog');

      await open.click();
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(open).toBeFocused();

      await open.click();
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
      await expect(dialog).toHaveCount(0);
      await expect(open).toBeFocused();

      // Keyboard-only open, then discard unconfirmed rows.
      await open.focus();
      await page.keyboard.press('Enter');
      await expect(dialog).toBeVisible();
      await upload(page, [SHOTS.discard]);
      await expect(rowFor(page, 'Mock Focus')).toBeVisible();
      await page.keyboard.press('Escape');
      await page
        .getByRole('dialog')
        .filter({ hasText: /discard/i })
        .last()
        .getByRole('button', { name: 'Discard', exact: true })
        .click();
      await expect(dialog).toHaveCount(0);
      await expect(open).toBeFocused();
    });
  }

  test('mobile 390x844 shows stacked cards, without horizontal overflow', async ({
    page,
    capture,
  }) => {
    await stubTracker(page, { extract: threeShots });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    await upload(page, [SHOTS.isNew, SHOTS.strong, SHOTS.nameOnly]);
    await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(3);

    const card = rowFor(page, NEW_CONTACT.name);
    await expect(card).toBeVisible();
    // Mobile: the same row is a stacked card (controls below each other, not side by side).
    expect(await fieldLayout(card)).toMatchObject({ stacked: true, sideBySide: false });
    await expect(card.getByTestId('uhp-import-row-action')).toContainText(/create/i);
    await expect(rowFor(page, STRONG.name).getByTestId('uhp-import-row-action')).toContainText(
      /skip/i
    );
    // Controls stay reachable: the action select opens, and Confirm is reachable by scrolling.
    await rowFor(page, NAME_ONLY.name).getByTestId('uhp-import-row-action').click();
    await expect(page.getByRole('option', { name: /update existing/i })).toBeVisible();
    await page.keyboard.press('Escape');
    await dialog.getByTestId('uhp-import-confirm').scrollIntoViewIfNeeded();
    await expect(dialog.getByTestId('uhp-import-confirm')).toBeVisible();
    await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();

    const overflow = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth - innerWidth,
      dialog: (() => {
        const element = document.querySelector('[data-testid="uhp-import-dialog"]');
        return element ? element.scrollWidth - element.clientWidth : 0;
      })(),
    }));
    expect(overflow.page).toBeLessThanOrEqual(1);
    expect(overflow.dialog).toBeLessThanOrEqual(1);
    await capture('import-review-mobile');
  });
});
