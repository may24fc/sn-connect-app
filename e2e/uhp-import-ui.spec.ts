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
/** A second client that shares NAME_ONLY's name, so a row can have two matches. */
const TWIN = {
  id: randomUUID(),
  name: 'Mock Name Only',
  email: 'twin@example.com',
  phone: null as string | null,
};

const SHOTS = {
  isNew: 'shot-new.png',
  strong: 'shot-strong.png',
  nameOnly: 'shot-nameonly.png',
  rateLimited: 'shot-ratelimited.png',
  flaky: 'shot-flaky.png',
  discard: 'shot-discard.png',
  conflict: 'shot-conflict.png',
  second: 'shot-second.png',
  third: 'shot-third.png',
  nameOnlyAgain: 'shot-nameonly-again.png',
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
  /** Client ids whose `GET /api/uhp/clients/<id>` answers 404, like an archived client. */
  archivedIds: Set<string>;
  /** Every `GET /api/uhp/clients/<id>` (the live probe and the detail dialog). */
  clientGets: Array<string>;
  /** Times the tracker list was loaded (page load, plus every refresh after an import). */
  trackerLoads: number;
};

type CheckEntry = {
  clientKey: string;
  strength: 'strong' | 'name' | null;
  matches: Array<ExistingClient>;
  batchDuplicateOf: string | null;
};
type CheckRow = { clientKey: string; name: string };

/** A request that waits until the test opens the gate, so a mutation can be held in flight. */
type Gate = { wait: Promise<void>; open: () => void };
function gate(): Gate {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

type HarnessOptions = {
  extract: Record<string, Stub>;
  /** Commit replies in order; the last one repeats. Defaults to a faithful happy-path reply. */
  commitReplies?: Array<(body: CommitBody) => { status: number; body: unknown }>;
  /** Overrides the duplicate check; `call` counts from 0. Return undefined for the default. */
  check?: (rows: Array<CheckRow>, call: number) => Array<CheckEntry> | undefined;
  /** Held commit POSTs, by commit number (0 is the first); a missing entry answers at once. */
  commitGates?: Array<Gate | undefined>;
  /** Holds the undo DELETE until opened. */
  undoGate?: Gate;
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
  createdByBatch.set(body.batchId, [...(createdByBatch.get(body.batchId) ?? []), ...newClients]);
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
    archivedIds: new Set(),
    clientGets: [],
    trackerLoads: 0,
  };
  const createdByBatch = new Map<string, Array<ExistingClient>>();

  const emptyCounts = { replied: 0, declined: 0, weForm: 0 };
  await page.route(
    (url) => url.pathname === '/api/uhp/clients',
    async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      harness.trackerLoads += 1;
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
    const { rows } = route.request().postDataJSON() as { rows: Array<CheckRow> };
    const call = harness.checkBodies.length;
    harness.checkBodies.push(rows);
    const custom = options.check?.(rows, call);
    const seen = new Map<string, string>();
    const data =
      custom ??
      rows.map((row) => {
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
    const index = harness.commits.length;
    const custom = replies[Math.min(index, replies.length - 1)];
    harness.commits.push(body);
    await options.commitGates?.[index]?.wait;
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

  // `GET /api/uhp/clients/<id>`: the already-imported liveness probe and the client detail
  // dialog share it. An archived client answers 404 (the probe's "not live" signal).
  await page.route(
    (url) => /^\/api\/uhp\/clients\/[0-9a-f-]{36}$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const id = new URL(route.request().url()).pathname.split('/').pop() ?? '';
      harness.clientGets.push(id);
      if (harness.archivedIds.has(id)) {
        return route.fulfill({ status: 404, json: { error: 'Client not found' } });
      }
      const known = harness.trackerClients.find((client) => client.id === id);
      return route.fulfill({
        json: {
          data: {
            client: {
              id,
              name: known?.name ?? 'Mock Saved Client',
              status: 'Prospect',
              client_type: 'Client',
              interest_state: 'unknown',
              source_name: '24FC',
              source_url: null,
              email: known?.email ?? null,
              phone: known?.phone ?? null,
            },
            activities: [],
            notes: [],
            attachments: [],
          },
        },
      });
    }
  );

  // PR1 undo shape (plan.md 11.7): `{ data: { deleted, kept } }`.
  await page.route(/\/api\/uhp\/clients\/import\/[0-9a-f-]{36}$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const batchId = new URL(route.request().url()).pathname.split('/').pop() ?? '';
    harness.undoUrls.push(batchId);
    await options.undoGate?.wait;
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

const RACED = { name: 'Mock Raced Contact', phone: null, email: 'raced@example.com' };
const partlySavedExtract = {
  [SHOTS.isNew]: okContact(NEW_CONTACT),
  [SHOTS.nameOnly]: okContact({ name: NAME_ONLY.name, phone: FILL_PHONE, email: 'new@x.com' }),
  [SHOTS.conflict]: okContact(RACED),
};

/** 207: one client created (outreach not logged), one filled with a kept phone, one conflict. */
function partlySavedReply(body: CommitBody): { status: number; body: unknown } {
  const keyOf = (name: string) => body.rows.find((row) => row.name === name)?.clientKey;
  return {
    status: 207,
    body: {
      data: {
        batchId: body.batchId,
        created: [{ clientKey: keyOf(NEW_CONTACT.name), id: randomUUID() }],
        updated: [
          {
            clientKey: keyOf(NAME_ONLY.name),
            id: NAME_ONLY.id,
            filledFields: ['email'],
            keptExisting: ['phone'],
          },
        ],
        unchanged: [],
        skipped: 0,
        alreadyImported: [],
        conflicts: [
          { clientKey: keyOf(RACED.name), reason: 'existing_match', matches: [{ ...STRONG }] },
        ],
        // The created client's Initial outreach activity could not be written.
        outreachLogged: false,
      },
    },
  };
}

/** 207 with nothing written: the only row conflicts. */
function conflictOnlyReply(body: CommitBody): { status: number; body: unknown } {
  return {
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
  };
}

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
    // A new result moves focus to its heading, so the outcome is announced.
    await expect(panel.getByRole('heading')).toBeFocused();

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

    // Closing the dialog still hands focus back to the page's Import contacts button.
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('uhp-import-open')).toBeFocused();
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

  /** The extraction a name-only screenshot yields, plus a check that matches by name prefix. */
  const nameMatches = (matches: Array<ExistingClient>) => (rows: Array<CheckRow>) =>
    rows.map((row) => {
      const hit = matches.length > 0 && row.name.startsWith(NAME_ONLY.name);
      return {
        clientKey: row.clientKey,
        strength: hit ? ('name' as const) : null,
        matches: hit ? matches : [],
        batchDuplicateOf: null,
      };
    });

  const firstRow = (page: Page) =>
    page.getByTestId('uhp-import-dialog').getByTestId('uhp-import-row').first();
  const chooseAction = async (page: Page, row: Locator, option: RegExp) => {
    await row.getByTestId('uhp-import-row-action').click();
    await page.getByRole('option', { name: option }).click();
  };

  test('a second commit holds Undo, and an Undo holds Confirm (one mutation at a time)', async ({
    page,
    capture,
  }) => {
    const secondCommit = gate();
    const undoGate = gate();
    const harness = await stubTracker(page, {
      extract: {
        [SHOTS.isNew]: okContact(NEW_CONTACT),
        [SHOTS.second]: okContact({ name: 'Mock Second New', phone: null, email: null }),
        [SHOTS.third]: okContact({ name: 'Mock Third New', phone: null, email: null }),
      },
      commitGates: [undefined, secondCommit],
      undoGate,
    });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    const confirm = dialog.getByTestId('uhp-import-confirm');
    const undo = page.getByTestId('uhp-import-undo');

    await upload(page, [SHOTS.isNew]);
    await expect(rowFor(page, NEW_CONTACT.name)).toBeVisible();
    await confirm.click();
    await expect(page.getByTestId('uhp-import-result')).toBeVisible();
    await expect(undo).toBeEnabled();

    // A second commit in the same batch, held in flight: Undo must not start meanwhile.
    await upload(page, [SHOTS.second]);
    await expect(rowFor(page, 'Mock Second New')).toBeVisible();
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect.poll(() => harness.commits.length).toBe(2);
    await expect(undo).toBeDisabled();
    await expect(confirm).toBeDisabled();
    await expect(dialog.getByTestId('uhp-import-recheck')).toBeDisabled();
    await capture('import-lock-commit-pending');
    expect(harness.undoUrls).toEqual([]);
    secondCommit.open();
    await expect(undo).toBeEnabled();
    expect(harness.commits[1]?.batchId).toBe(harness.commits[0]?.batchId);

    // Undo in flight (held): a new row's Confirm is blocked until it finishes.
    await upload(page, [SHOTS.third]);
    await expect(rowFor(page, 'Mock Third New')).toBeVisible();
    await expect(confirm).toBeEnabled();
    await undo.click();
    await expect.poll(() => harness.undoUrls.length).toBe(1);
    await expect(confirm).toBeDisabled();
    await expect(undo).toBeDisabled();
    await expect(dialog.getByTestId('uhp-import-recheck')).toBeDisabled();
    expect(harness.commits).toHaveLength(2);
    await capture('import-lock-undo-pending');
    undoGate.open();
    // Both commits of the batch are undone together, and Confirm is usable again.
    await expect(page.getByText('Removed 2 clients.', { exact: true })).toBeVisible();
    await expect(confirm).toBeEnabled();
    expect(harness.undoUrls).toEqual([harness.commits[0]?.batchId]);
  });

  const EDITED = 'You edited this contact, so choose the action again.';

  test('editing a row after an explicit Update or Add as new holds it for a new decision', async ({
    page,
    capture,
  }) => {
    const harness = await stubTracker(page, {
      extract: {
        [SHOTS.nameOnly]: okContact({ name: NAME_ONLY.name, phone: FILL_PHONE, email: null }),
        [SHOTS.nameOnlyAgain]: okContact({ name: NAME_ONLY.name, phone: null, email: null }),
      },
      check: nameMatches([NAME_ONLY]),
    });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    const confirm = dialog.getByTestId('uhp-import-confirm');
    const recheck = dialog.getByTestId('uhp-import-recheck');

    await upload(page, [SHOTS.nameOnly]);
    const row = firstRow(page);
    const action = row.getByTestId('uhp-import-row-action');
    await expect(row).toHaveAttribute('data-check-state', 'checked');
    await chooseAction(page, row, /add as new/i);
    await expect(row).toHaveAttribute('data-choice', 'add_as_new');
    await expect(confirm).toHaveText('Import 1 contact');
    await expect(confirm).toBeEnabled();

    // Editing the name keeps the choice but puts it on hold: nothing is sent until the user
    // decides again, so a stale "Add as new" can never carry confirmNameMatch.
    await row.getByRole('textbox').first().fill(`${NAME_ONLY.name} Jr`);
    await expect(row).toHaveAttribute('data-choice', 'add_as_new');
    await expect(row).toHaveAttribute('data-decision-needed', 'true');
    await expect(row).toContainText(EDITED);
    await expect(action).toContainText('Choose an action');
    await expect(confirm).toBeDisabled();
    await capture('import-edited-needs-decision');

    // A re-check does not decide for the user either.
    await recheck.click();
    await expect.poll(() => harness.checkBodies.length).toBeGreaterThanOrEqual(2);
    await expect(row).toHaveAttribute('data-check-state', 'checked');
    await expect(row).toHaveAttribute('data-decision-needed', 'true');
    await expect(confirm).toBeDisabled();
    expect(harness.commits).toEqual([]);

    // Skip is a decision that never writes: it unblocks Confirm, and goes out as a plain skip.
    await chooseAction(page, row, /^skip/i);
    await expect(row).not.toHaveAttribute('data-decision-needed', 'true');
    await expect(confirm).toHaveText('Skip 1 contact');
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect.poll(() => harness.commits.length).toBe(1);
    const held = harness.commits[0]?.rows[0];
    expect(held).toMatchObject({ action: 'skip', name: `${NAME_ONLY.name} Jr` });
    expect(JSON.stringify(harness.commits[0])).not.toContain('confirmNameMatch');

    // Choosing Add as new again, after the edit and a fresh check, does carry the confirmation.
    await upload(page, [SHOTS.nameOnlyAgain]);
    const again = firstRow(page);
    await expect(again).toHaveAttribute('data-check-state', 'checked');
    await chooseAction(page, again, /add as new/i);
    await again.getByRole('textbox').nth(1).fill('0488 123 456');
    await expect(again).toHaveAttribute('data-decision-needed', 'true');
    await expect(confirm).toBeDisabled();
    await recheck.click();
    await expect(again).toHaveAttribute('data-check-state', 'checked');
    await expect(confirm).toBeDisabled();
    await chooseAction(page, again, /add as new/i);
    await expect(again).not.toHaveAttribute('data-decision-needed', 'true');
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect.poll(() => harness.commits.length).toBe(2);
    expect(harness.commits[1]?.rows[0]).toMatchObject({
      action: 'create',
      confirmNameMatch: true,
      phone: '0488 123 456',
    });
  });

  test('an explicit Skip survives an edit and a re-check, and a defaulted row returns to its default', async ({
    page,
    capture,
  }) => {
    const harness = await stubTracker(page, {
      extract: {
        [SHOTS.isNew]: okContact(NEW_CONTACT),
        [SHOTS.second]: okContact({ name: 'Mock Second New', phone: null, email: null }),
      },
    });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    const confirm = dialog.getByTestId('uhp-import-confirm');
    await upload(page, [SHOTS.isNew, SHOTS.second]);
    await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
    const skipped = rowFor(page, NEW_CONTACT.name);
    const defaulted = rowFor(page, 'Mock Second New');
    await expect(defaulted).toHaveAttribute('data-check-state', 'checked');
    await expect(defaulted).toHaveAttribute('data-choice', 'create');

    // Explicit Skip, then an edit, then a re-check that finds no match: still Skip.
    await chooseAction(page, skipped, /^skip/i);
    await expect(skipped).toHaveAttribute('data-choice', 'skip');
    await skipped.getByRole('textbox').first().fill('Mock Brand New Renamed');
    const renamed = rowFor(page, 'Mock Brand New Renamed');
    await expect(renamed).toHaveAttribute('data-choice', 'skip');
    await expect(renamed).not.toHaveAttribute('data-decision-needed', 'true');
    // A row nobody chose for is back at its default, with no decision to make.
    await defaulted.getByRole('textbox').first().fill('Mock Second Renamed');
    const second = rowFor(page, 'Mock Second Renamed');
    await expect(second).toHaveAttribute('data-choice', 'create');
    await expect(second).not.toHaveAttribute('data-decision-needed', 'true');
    await expect(second.getByTestId('uhp-import-row-action')).toContainText(/create/i);

    await dialog.getByTestId('uhp-import-recheck').click();
    await expect(renamed).toHaveAttribute('data-check-state', 'checked');
    await expect(second).toHaveAttribute('data-check-state', 'checked');
    await expect(renamed).toHaveAttribute('data-choice', 'skip');
    await expect(second).toHaveAttribute('data-choice', 'create');
    await expect(confirm).toHaveText('Import 1 contact');
    await expect(confirm).toBeEnabled();
    await capture('import-explicit-skip-kept');

    await confirm.click();
    await expect.poll(() => harness.commits.length).toBe(1);
    const rows = harness.commits[0]?.rows ?? [];
    expect(rows.find((row) => row.name === 'Mock Brand New Renamed')).toMatchObject({
      action: 'skip',
    });
    expect(rows.find((row) => row.name === 'Mock Second Renamed')).toMatchObject({
      action: 'create',
    });
  });

  test('with two matches Update needs a picked target before Confirm is enabled', async ({
    page,
    capture,
  }) => {
    const harness = await stubTracker(page, {
      extract: {
        [SHOTS.nameOnly]: okContact({ name: NAME_ONLY.name, phone: FILL_PHONE, email: null }),
      },
      check: (rows) => nameMatches([NAME_ONLY, TWIN])(rows),
    });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    const confirm = dialog.getByTestId('uhp-import-confirm');

    await upload(page, [SHOTS.nameOnly]);
    const row = firstRow(page);
    await expect(row).toHaveAttribute('data-check-state', 'checked');
    await expect(row.getByRole('button', { name: /^Open existing client/ })).toHaveCount(2);

    // Update with two matches picks nothing for the user: Confirm waits for an explicit target.
    await chooseAction(page, row, /update existing/i);
    const target = row.getByRole('combobox', { name: 'Client to update' });
    await expect(target).toContainText('Choose a client');
    await expect(confirm).toBeDisabled();
    await expect(row).toContainText('Choose the client to update');
    await capture('import-two-matches-no-target');

    await target.click();
    await page.getByRole('option', { name: /twin@example\.com/ }).click();
    await expect(target).toContainText('twin@example.com');
    await expect(row).not.toContainText('Choose the client to update');
    await expect(confirm).toBeEnabled();
    await expect(confirm).toHaveText('Import 1 contact');
    await confirm.click();
    await expect.poll(() => harness.commits.length).toBe(1);
    expect(harness.commits[0]?.rows[0]).toMatchObject({
      action: 'update',
      targetClientId: TWIN.id,
    });
  });

  // A re-check that no longer lists the chosen client must not turn the row into Create or Skip,
  // and must not write to another match: the row waits for an explicit new decision.
  for (const scenario of [
    { name: 'no matches are left', after: [] as Array<ExistingClient> },
    { name: 'other matches are left', after: [TWIN] },
  ]) {
    test(`a vanished Update target needs a new decision when ${scenario.name}`, async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, {
        extract: {
          [SHOTS.nameOnly]: okContact({ name: NAME_ONLY.name, phone: FILL_PHONE, email: null }),
        },
        // First check: two clients share the name. Every later check: `scenario.after`.
        check: (rows, call) => nameMatches(call === 0 ? [NAME_ONLY, TWIN] : scenario.after)(rows),
      });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      const confirm = dialog.getByTestId('uhp-import-confirm');
      await upload(page, [SHOTS.nameOnly]);
      const row = firstRow(page);
      await expect(row).toHaveAttribute('data-check-state', 'checked');
      await chooseAction(page, row, /update existing/i);
      const target = row.getByRole('combobox', { name: 'Client to update' });
      await target.click();
      await page.getByRole('option', { name: /Mock Name Only$/ }).click();
      await expect(confirm).toBeEnabled();
      await expect(row).not.toHaveAttribute('data-decision-needed', 'true');

      await dialog.getByTestId('uhp-import-recheck').click();
      await expect.poll(() => harness.checkBodies.length).toBeGreaterThanOrEqual(2);

      // The choice is kept as Update but pending: placeholder action, no target, Confirm blocked.
      const action = row.getByTestId('uhp-import-row-action');
      await expect(row).toHaveAttribute('data-decision-needed', 'true');
      await expect(row).toHaveAttribute('data-choice', 'update');
      await expect(action).toContainText('Choose an action');
      await expect(action).not.toContainText(/skip|create|update existing/i);
      await expect(row.getByText('Client to update')).toHaveCount(0);
      await expect(row).toContainText(
        'The client you chose to update is no longer available, so choose again.'
      );
      await expect(confirm).toBeDisabled();
      // The held row is neither saved nor skipped, and the footer says so.
      await expect(dialog.getByTestId('uhp-import-held')).toHaveText(/1 contact needs a decision/);
      await expect(confirm).toHaveText('Import contacts');
      await expect(row.getByRole('button', { name: /^Open existing client/ })).toHaveCount(
        scenario.after.length
      );
      await capture(`import-target-gone-${scenario.after.length ? 'others-left' : 'none-left'}`);

      // An edit is not a choice: the row still waits, and the old target is never written.
      await row.getByRole('textbox').nth(1).fill('0499 000 111');
      await expect(row).toHaveAttribute('data-decision-needed', 'true');
      await expect(confirm).toBeDisabled();
      expect(harness.commits).toEqual([]);

      // A fresh check (the edit made the row unchecked) and an explicit choice unblock Confirm.
      await dialog.getByTestId('uhp-import-recheck').click();
      await expect(row).toHaveAttribute('data-check-state', 'checked');
      await expect(row).toHaveAttribute('data-decision-needed', 'true');
      await expect(confirm).toBeDisabled();
      if (scenario.after.length) {
        await chooseAction(page, row, /update existing/i);
        await expect(row).not.toHaveAttribute('data-decision-needed', 'true');
        await expect(row.getByRole('combobox', { name: 'Client to update' })).toContainText(
          'twin@example.com'
        );
        await expect(confirm).toBeEnabled();
        await confirm.click();
        await expect.poll(() => harness.commits.length).toBe(1);
        expect(harness.commits[0]?.rows[0]).toMatchObject({
          action: 'update',
          targetClientId: TWIN.id,
        });
        expect(JSON.stringify(harness.commits[0])).not.toContain(NAME_ONLY.id);
      } else {
        await chooseAction(page, row, /^skip/i);
        await expect(row).not.toHaveAttribute('data-decision-needed', 'true');
        await expect(row).toHaveAttribute('data-choice', 'skip');
        await expect(confirm).toHaveText('Skip 1 contact');
        await expect(confirm).toBeEnabled();
        await confirm.click();
        await expect.poll(() => harness.commits.length).toBe(1);
        expect(harness.commits[0]?.rows[0]).toMatchObject({ action: 'skip' });
        expect(harness.commits[0]?.rows[0]).not.toHaveProperty('targetClientId');
      }
    });
  }

  test('a result with only already-imported rows refreshes the tracker and allows Undo', async ({
    page,
    capture,
  }) => {
    const savedEarlier = randomUUID();
    const harness = await stubTracker(page, {
      extract: { [SHOTS.isNew]: okContact(NEW_CONTACT) },
      // The reply to an earlier attempt was lost; the server now reports the row as saved.
      commitReplies: [
        (body) => ({
          status: 200,
          body: {
            data: {
              batchId: body.batchId,
              created: [],
              updated: [],
              unchanged: [],
              skipped: 0,
              alreadyImported: [{ clientKey: body.rows[0]?.clientKey, id: savedEarlier }],
              conflicts: [],
              outreachLogged: true,
            },
          },
        }),
      ],
    });
    await page.goto('/uhp/clients');
    await expect(trackerRow(page, STRONG.name)).toHaveCount(1);
    const loadsBefore = harness.trackerLoads;
    const dialog = await openDialog(page);
    await upload(page, [SHOTS.isNew]);
    await expect(rowFor(page, NEW_CONTACT.name)).toBeVisible();
    await dialog.getByTestId('uhp-import-confirm').click();

    const panel = page.getByTestId('uhp-import-result');
    await expect(panel).toHaveAttribute('data-outcome', 'saved');
    await expect(panel.getByRole('heading')).toHaveText('Import saved');
    await expectCount(panel, 'Saved earlier', 1);
    await expectCount(panel, 'Created', 0);
    // The tracker behind the dialog was reloaded, and the live client got its screenshot.
    await expect.poll(() => harness.trackerLoads).toBeGreaterThan(loadsBefore);
    await expect.poll(() => harness.clientGets).toContain(savedEarlier);
    await expect.poll(() => harness.attachmentUploads.join()).toContain(savedEarlier);
    await expect(page.getByTestId('uhp-import-archived')).toHaveCount(0);
    // Undo is offered: the batch holds a live client.
    await expect(page.getByTestId('uhp-import-undo')).toBeEnabled();
    await capture('import-already-imported-only');
    await page.getByTestId('uhp-import-undo').click();
    await expect.poll(() => harness.undoUrls.length).toBe(1);
  });

  test('an already-imported client that was archived gets no screenshot and is named', async ({
    page,
    capture,
  }) => {
    const archivedId = randomUUID();
    const harness = await stubTracker(page, {
      extract: { [SHOTS.isNew]: okContact(NEW_CONTACT) },
      commitReplies: [
        (body) => ({
          status: 200,
          body: {
            data: {
              batchId: body.batchId,
              created: [],
              updated: [],
              unchanged: [],
              skipped: 0,
              alreadyImported: [{ clientKey: body.rows[0]?.clientKey, id: archivedId }],
              conflicts: [],
              outreachLogged: true,
            },
          },
        }),
      ],
    });
    // The probe `GET /api/uhp/clients/<id>` finds the client already removed (for example by Undo).
    harness.archivedIds.add(archivedId);
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    await upload(page, [SHOTS.isNew]);
    await expect(rowFor(page, NEW_CONTACT.name)).toBeVisible();
    await dialog.getByTestId('uhp-import-confirm').click();

    const note = page.getByTestId('uhp-import-archived');
    await expect(note).toBeVisible();
    await expect(note).toContainText(NEW_CONTACT.name);
    await expect(note).toContainText(/has since been removed/);
    expect(harness.clientGets).toContain(archivedId);
    // Never attached to a removed client, and there is nothing live to undo.
    expect(harness.attachmentUploads).toEqual([]);
    await expect(page.getByTestId('uhp-import-undo')).toHaveCount(0);
    await capture('import-already-imported-archived');
  });

  test('a partly saved import lists kept values and warns that outreach was not logged', async ({
    page,
    capture,
  }) => {
    const raced = RACED;
    const harness = await stubTracker(page, {
      extract: partlySavedExtract,
      commitReplies: [partlySavedReply],
    });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    await upload(page, [SHOTS.isNew, SHOTS.nameOnly, SHOTS.conflict]);
    await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(3);
    await chooseAction(page, rowFor(page, NAME_ONLY.name), /update existing/i);
    await dialog.getByTestId('uhp-import-confirm').click();
    await expect.poll(() => harness.commits.length).toBe(1);

    const panel = page.getByTestId('uhp-import-result');
    await expect(panel).toHaveAttribute('data-outcome', 'partial');
    await expect(panel.getByRole('heading')).toHaveText('Import partly saved');
    await expectCount(panel, 'Created', 1);
    await expectCount(panel, 'Updated', 1);
    await expectCount(panel, 'Conflicts', 1);
    // keptExisting: the client and the field that was not overwritten.
    const kept = page.getByTestId('uhp-import-kept-existing');
    await expect(kept).toContainText('A different value is already on file');
    await expect(kept).toContainText(`${NAME_ONLY.name}: kept the existing phone`);
    // The client was created, but without the Initial outreach activity.
    const warning = page.getByTestId('uhp-import-outreach-not-logged');
    await expect(warning).toContainText('1 contact saved without an Initial outreach activity');
    // The conflicted row stays with its reason; the others have left the grid.
    await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(1);
    await expect(rowFor(page, raced.name)).toContainText(/not saved/i);
    await capture('import-partly-saved');
  });

  test.describe('rejected files', () => {
    const status = (page: Page, name: string) =>
      page
        .getByTestId('uhp-import-dialog')
        .getByTestId('uhp-import-file-status')
        .filter({ hasText: name });

    test('a file over 10 MB and a .txt file are listed with the reason', async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, { extract: {} });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await dialog.locator('input[type="file"]').setInputFiles([
        { name: 'too-big.png', mimeType: 'image/png', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) },
        { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') },
      ]);

      const big = status(page, 'too-big.png');
      await expect(big).toHaveAttribute('data-status', 'rejected');
      await expect(big).toContainText('Not added');
      await expect(big).toContainText('Larger than 10 MB');
      const text = status(page, 'notes.txt');
      await expect(text).toHaveAttribute('data-status', 'rejected');
      await expect(text).toContainText('Not added');
      await expect(text).toContainText(/not supported/i);
      // Nothing was read, and there is nothing to import.
      expect(harness.extractCalls).toEqual([]);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
      await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();
      await capture('import-rejected-size-and-type');
    });

    test('the 21st screenshot is not added, and the first 20 are read', async ({
      page,
      capture,
    }) => {
      test.slow();
      const names = Array.from(
        { length: 21 },
        (_, index) => `bulk-${String(index + 1).padStart(2, '0')}.png`
      );
      const extract: Record<string, Stub> = {};
      for (const [index, name] of names.entries()) {
        extract[name] = okContact({ name: `Bulk Contact ${index + 1}`, phone: null, email: null });
      }
      const harness = await stubTracker(page, { extract });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, names);

      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(20);
      await expect(dialog.getByTestId('uhp-import-file-status')).toHaveCount(21);
      const last = status(page, 'bulk-21.png');
      await expect(last).toHaveAttribute('data-status', 'rejected');
      await expect(last).toContainText('Not added');
      await expect(last).toContainText('Only 20 files can be added');
      await expect(
        dialog.locator('[data-testid="uhp-import-file-status"][data-status="rejected"]')
      ).toHaveCount(1);
      expect(harness.extractCalls).toHaveLength(20);
      expect(harness.extractCalls).not.toContain('bulk-21.png');
      await capture('import-rejected-21st-file');
    });
  });

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    test(`focus returns to where the discard prompt came from (${viewport.name})`, async ({
      page,
    }) => {
      await stubTracker(page, {
        extract: { [SHOTS.discard]: okContact({ name: 'Mock Focus', phone: null, email: null }) },
      });
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.discard]);
      await expect(rowFor(page, 'Mock Focus')).toBeVisible();
      const prompt = page.getByRole('dialog').filter({ hasText: /discard unconfirmed/i });
      const keep = prompt.getByRole('button', { name: 'Keep reviewing', exact: true });

      // Opened with Escape while a field has focus: Keep reviewing puts the cursor back there.
      const name = firstRow(page).getByRole('textbox').first();
      await name.focus();
      await page.keyboard.press('Escape');
      await expect(prompt).toBeVisible();
      await keep.click();
      await expect(prompt).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await expect(name).toBeFocused();

      // Opened from the footer Cancel button: focus goes back to that button.
      const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
      await cancel.scrollIntoViewIfNeeded();
      await cancel.click();
      await expect(prompt).toBeVisible();
      await keep.click();
      await expect(prompt).toHaveCount(0);
      await expect(cancel).toBeFocused();
    });

    test(`closing the client detail opened by Open existing returns focus to it (${viewport.name})`, async ({
      page,
    }) => {
      const harness = await stubTracker(page, { extract: threeShots });
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.strong]);
      const opener = dialog.getByRole('button', { name: `Open existing client ${STRONG.name}` });
      await expect(opener).toBeVisible();
      await opener.focus();
      await opener.click();

      // The detail opens over the import dialog, which keeps its rows.
      const detail = page.getByRole('dialog').filter({ hasText: STRONG.name }).last();
      await expect.poll(() => harness.clientGets).toContain(STRONG.id);
      await expect(detail.getByRole('heading', { name: STRONG.name })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(1);
      await expect(dialog).toBeVisible();
      await expect(rowFor(page, STRONG.name)).toBeVisible();
      await expect(opener).toBeFocused();
    });
  }

  test.describe('result panel position (390x844)', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    /**
     * Panel and heading are on screen, and the heading has the focus. Only the dialog body
     * scrolls: the frame keeps its title in view, and the footer stays at the frame's bottom.
     */
    async function expectResultInView(page: Page) {
      const dialog = page.getByTestId('uhp-import-dialog');
      const panel = page.getByTestId('uhp-import-result');
      const heading = panel.getByRole('heading');
      await expect(panel).toBeVisible();
      await expect(heading).toBeInViewport({ ratio: 1 });
      await expect(heading).toBeFocused();

      // The frame itself never scrolls (an overflow-hidden container can, programmatically).
      await expect.poll(() => dialog.evaluate((el) => el.scrollTop)).toBe(0);
      await expect(
        dialog.getByRole('heading', { name: 'Import contacts', exact: true })
      ).toBeInViewport({
        ratio: 1,
      });
      // No gap under the footer: its bottom edge is the frame's bottom edge less the frame's padding.
      const footer = dialog.getByTestId('uhp-import-confirm').locator('xpath=..');
      const edges = await Promise.all([
        footer.boundingBox(),
        dialog.boundingBox(),
        dialog.evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingBottom)),
      ]);
      const [footerBox, frameBox, framePadding] = edges;
      if (!(footerBox && frameBox)) throw new Error('Dialog geometry unavailable');
      expect(
        Math.abs(frameBox.y + frameBox.height - framePadding - (footerBox.y + footerBox.height)),
        'footer bottom edge sits at the dialog bottom edge'
      ).toBeLessThanOrEqual(1);
      return { panel, heading };
    }

    test('a partly saved Confirm brings the result into view and focuses its heading', async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, {
        extract: partlySavedExtract,
        commitReplies: [partlySavedReply],
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.isNew, SHOTS.nameOnly, SHOTS.conflict]);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(3);
      await chooseAction(page, rowFor(page, NAME_ONLY.name), /update existing/i);
      // Confirm sits at the bottom of the card list, so the result starts out of view.
      await dialog.getByTestId('uhp-import-confirm').click();
      await expect.poll(() => harness.commits.length).toBe(1);

      const { panel, heading } = await expectResultInView(page);
      await expect(panel).toHaveAttribute('data-outcome', 'partial');
      await expect(heading).toHaveText('Import partly saved');
      // The conflicted row is still there, below the result.
      await expect(rowFor(page, RACED.name)).toContainText(/not saved/i);
      await capture('import-partly-saved-mobile-in-view');

      // Closing still returns focus to the opener: Escape, the discard prompt, then Discard.
      await page.keyboard.press('Escape');
      await page
        .getByRole('dialog')
        .filter({ hasText: /discard unconfirmed/i })
        .getByRole('button', { name: 'Discard', exact: true })
        .click();
      await expect(page.getByTestId('uhp-import-dialog')).toHaveCount(0);
      await expect(page.getByTestId('uhp-import-open')).toBeFocused();
    });

    test('a conflicts-only Confirm brings the result into view and focuses its heading', async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, {
        extract: { [SHOTS.conflict]: okContact(RACED) },
        commitReplies: [
          conflictOnlyReply,
          // The retry only skips the conflicted row.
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
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.conflict]);
      await expect(rowFor(page, RACED.name)).toBeVisible();
      await dialog.getByTestId('uhp-import-confirm').click();
      await expect.poll(() => harness.commits.length).toBe(1);

      const { panel, heading } = await expectResultInView(page);
      await expect(panel).toHaveAttribute('data-outcome', 'attention');
      await expect(heading).toHaveText('Nothing saved yet');
      await capture('import-conflicts-only-mobile-in-view');

      // A second result (the conflict is skipped) is announced again.
      await chooseAction(page, rowFor(page, RACED.name), /^skip/i);
      await dialog.getByTestId('uhp-import-confirm').click();
      await expect.poll(() => harness.commits.length).toBe(2);
      await expect(panel).toHaveAttribute('data-outcome', 'none');
      await expectResultInView(page);

      // No rows left: Escape closes straight away and focus returns to the opener.
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('uhp-import-dialog')).toHaveCount(0);
      await expect(page.getByTestId('uhp-import-open')).toBeFocused();
    });
  });

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    test(`a held row explains itself in its card and in the footer (${viewport.name})`, async ({
      page,
      capture,
    }) => {
      await stubTracker(page, {
        extract: {
          [SHOTS.isNew]: okContact(NEW_CONTACT),
          [SHOTS.nameOnly]: okContact({ name: NAME_ONLY.name, phone: FILL_PHONE, email: null }),
        },
        check: (rows) => nameMatches([NAME_ONLY])(rows),
      });
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      const confirm = dialog.getByTestId('uhp-import-confirm');
      const footerCounts = dialog.locator('p', { hasText: /to save/ });
      await upload(page, [SHOTS.isNew, SHOTS.nameOnly]);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
      const fresh = rowFor(page, NEW_CONTACT.name);
      const nameOnly = rowFor(page, NAME_ONLY.name);
      await expect(nameOnly).toHaveAttribute('data-check-state', 'checked');
      await chooseAction(page, nameOnly, /add as new/i);

      // Nothing is held yet: both rows count, and there is no held notice.
      await expect(footerCounts).toHaveText('2 to save, 0 to skip');
      await expect(dialog.getByTestId('uhp-import-held')).toHaveCount(0);
      await expect(nameOnly.getByTestId('uhp-import-row-decision')).toHaveCount(0);
      await expect(nameOnly.getByTestId('uhp-import-row-action')).not.toHaveAttribute(
        'aria-describedby',
        /.+/
      );

      // Edit the name: the row is held for a decision.
      await nameOnly.getByRole('textbox').first().fill(`${NAME_ONLY.name} Jr`);
      const held = dialog
        .getByTestId('uhp-import-row')
        .filter({ has: page.getByTestId('uhp-import-row-decision') });
      await expect(held).toHaveCount(1);
      await expect(held).toHaveAttribute('data-decision-needed', 'true');

      // Footer: the held row is in neither count, it is named, and Confirm is blocked.
      await expect(footerCounts).toHaveText('1 to save, 0 to skip · 1 contact needs a decision');
      await expect(dialog.getByTestId('uhp-import-held')).toHaveText(/1 contact needs a decision/);
      await expect(confirm).toBeDisabled();
      await expect(confirm).toHaveText('Import 1 contact');
      await expect(fresh).toHaveAttribute('data-choice', 'create');

      // Placement: the reason is inside the row card, under the action, and is not repeated
      // as a second note at the bottom of the card.
      const decision = held.getByTestId('uhp-import-row-decision');
      await expect(decision).toBeVisible();
      await expect(decision).toContainText(EDITED);
      await expect(held.getByText(EDITED)).toHaveCount(1);
      // The held filter stops matching once the row is decided, so keep a stable handle.
      const label = await held.getAttribute('aria-label');
      const card = dialog
        .getByTestId('uhp-import-row')
        .and(page.locator(`[aria-label="${label}"]`));
      const action = card.getByTestId('uhp-import-row-action');
      const [cardBox, actionBox, decisionBox] = await Promise.all([
        card.boundingBox(),
        action.boundingBox(),
        decision.boundingBox(),
      ]);
      if (!(cardBox && actionBox && decisionBox)) throw new Error('Row geometry unavailable');
      expect(decisionBox.y).toBeGreaterThanOrEqual(actionBox.y + actionBox.height - 1);
      expect(decisionBox.y + decisionBox.height).toBeLessThanOrEqual(
        cardBox.y + cardBox.height + 1
      );
      expect(decisionBox.x).toBeGreaterThanOrEqual(cardBox.x - 1);
      expect(decisionBox.x + decisionBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);
      // The action control is described by that reason, for screen readers.
      const reasonId = await decision.locator('p').getAttribute('id');
      expect(reasonId).toMatch(/\S/);
      await expect(action).toHaveAttribute('aria-describedby', reasonId ?? '');
      await capture(`import-held-row-${viewport.name}`);

      // Deciding clears the reason, the description and the footer notice.
      await chooseAction(page, held, /^skip/i);
      await expect(dialog.getByTestId('uhp-import-held')).toHaveCount(0);
      await expect(dialog.getByTestId('uhp-import-row-decision')).toHaveCount(0);
      await expect(action).not.toHaveAttribute('aria-describedby', /.+/);
      await expect(footerCounts).toHaveText('1 to save, 1 to skip');
    });
  }
});
