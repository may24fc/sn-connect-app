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
// One combined pattern for aborted or failed loads: multi-element arrays in nested test.use calls
// break the page guard, so each override stays a single-element array.
const RADIX_OR_ABORTED = new RegExp(
  `${RADIX_ID_HYDRATION.source}|Failed to load resource|ERR_ABORTED`
);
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
  softA: 'shot-soft-a.png',
  softB: 'shot-soft-b.png',
  pastedLater: 'shot-pasted-later.png',
  pastedOpen: 'shot-pasted-open.png',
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
  /** Soft email validation: the user kept an email the strict check flags. */
  emailApproved?: boolean;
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
  checkBodies: Array<Array<CheckRow>>;
  commits: Array<CommitBody>;
  /** Check and commit requests in the order they arrived. */
  order: Array<'check' | 'commit'>;
  undoUrls: Array<string>;
  attachmentUploads: Array<string>;
  trackerClients: Array<ExistingClient>;
  /** Client ids whose `GET /api/uhp/clients/<id>` answers 404, like an archived client. */
  archivedIds: Set<string>;
  /** Every `GET /api/uhp/clients/<id>` (the live probe and the detail dialog). */
  clientGets: Array<string>;
  /** Times the tracker list was loaded (page load, plus every refresh after an import). */
  trackerLoads: number;
  /** Number of `parse-sheet` requests (spreadsheet tab). */
  parseSheetCalls: number;
  /** Tracker list loads whose reply has been sent, by load number. */
  listServed: Array<number>;
};

type CheckEntry = {
  clientKey: string;
  strength: 'strong' | 'name' | null;
  matches: Array<ExistingClient>;
  batchDuplicateOf: string | null;
};
/** A row as the check route receives it; `email` is the effective one (null when not matched on). */
type CheckRow = { clientKey: string; name: string; email?: string | null };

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
  /** `parse-sheet` replies in order (spreadsheet tab); the last one repeats. */
  parseSheet?: Array<Stub>;
  /** Holds the first `parse-sheet` reply until opened, so the reading state can be observed. */
  parseSheetGate?: Gate;
  /** The staging hand-off reply; defaults to signed targets. */
  staging?: Stub;
  /** Tracker list loads (by number) that answer 500. */
  listFail?: Array<number>;
  /** Makes the undo request never answer (an aborted request). */
  undoAbort?: boolean;
  /** Held tracker list loads, by load number (0 is the page load); the held reply is a snapshot. */
  listGates?: Record<number, Gate>;
  /** Holds an extraction (by screenshot name) after the request arrives, until opened. */
  extractGates?: Record<string, Gate>;
  /** Held duplicate checks, by check number (0 is the first); a missing entry answers at once. */
  checkGates?: Array<Gate | undefined>;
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
    order: [],
    undoUrls: [],
    attachmentUploads: [],
    trackerClients: [{ ...STRONG }, { ...NAME_ONLY }],
    archivedIds: new Set(),
    clientGets: [],
    trackerLoads: 0,
    parseSheetCalls: 0,
    listServed: [],
  };
  const createdByBatch = new Map<string, Array<ExistingClient>>();

  const emptyCounts = { replied: 0, declined: 0, weForm: 0 };
  await page.route(
    (url) => url.pathname === '/api/uhp/clients',
    async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const load = harness.trackerLoads;
      harness.trackerLoads += 1;
      // The reply is what the server knew when the request arrived, even if it is held.
      const data = harness.trackerClients.map(clientRow);
      await options.listGates?.[load]?.wait;
      if (options.listFail?.includes(load)) {
        await route.fulfill({ status: 500, json: { error: 'Could not load clients' } });
        harness.listServed.push(load);
        return;
      }
      await route.fulfill({
        json: { data, filterCounts: emptyCounts, sources: ['24FC'] },
      });
      harness.listServed.push(load);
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
    const failure = options.staging?.();
    if (failure) {
      await route.fulfill({ status: failure.status, json: failure.body });
      return;
    }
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
    if (name) await options.extractGates?.[name]?.wait;
    if (!reply) {
      await route.fulfill({ status: 400, json: { error: 'Spec has no stub for this screenshot' } });
      return;
    }
    // Status 0 stands for a request that never gets an answer (a network failure).
    if (reply.status === 0) return route.abort('aborted');
    await route.fulfill({ status: reply.status, json: reply.body });
  });

  // PR3 parse-sheet shape (plan.md 13.2): `{ data: { rows, columns, ignoredColumns, skippedBlankRows } }`.
  const sheetReplies = options.parseSheet ?? [];
  await page.route(pathIs('/api/uhp/clients/import/parse-sheet'), async (route) => {
    const reply = sheetReplies[Math.min(harness.parseSheetCalls, sheetReplies.length - 1)]?.();
    harness.parseSheetCalls += 1;
    if (harness.parseSheetCalls === 1) await options.parseSheetGate?.wait;
    if (!reply) {
      await route.fulfill({ status: 400, json: { error: 'Spec has no stub for this file' } });
      return;
    }
    await route.fulfill({ status: reply.status, json: reply.body });
  });

  // PR1 check shape: `{ data: [{ clientKey, strength, matches, batchDuplicateOf }] }`.
  await page.route(pathIs('/api/uhp/clients/import/check'), async (route) => {
    const { rows } = route.request().postDataJSON() as { rows: Array<CheckRow> };
    const call = harness.checkBodies.length;
    harness.checkBodies.push(rows);
    harness.order.push('check');
    await options.checkGates?.[call]?.wait;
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
    harness.order.push('commit');
    await options.commitGates?.[index]?.wait;
    const reply = custom ? custom(body) : applyCommit(harness, createdByBatch, body);
    // Status 0 stands for a reply that never arrived: the browser sees an aborted request.
    if (reply.status === 0) return route.abort('aborted');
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
    if (options.undoAbort) return route.abort('aborted');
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

/** Dispatches a paste of one PNG on `target`, like Ctrl+V with an image on the clipboard. */
async function pasteImage(target: Locator, fileName: string) {
  await target.evaluate(
    (element, [name, base64]) => {
      const bytes = Uint8Array.from(atob(base64 as string), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], name as string, { type: 'image/png' }));
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
      );
    },
    [fileName, PNG.toString('base64')]
  );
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

  test('Show for "Choose the client to update" focuses the client picker, not the action', async ({
    page,
  }) => {
    await stubTracker(page, {
      extract: {
        [SHOTS.nameOnly]: okContact({ name: NAME_ONLY.name, phone: FILL_PHONE, email: null }),
      },
      check: (rows) => nameMatches([NAME_ONLY, TWIN])(rows),
    });
    await page.goto('/uhp/clients');
    const dialog = await openDialog(page);
    await upload(page, [SHOTS.nameOnly]);
    const row = firstRow(page);
    await expect(row).toHaveAttribute('data-check-state', 'checked');
    await chooseAction(page, row, /update existing/i);
    const target = row.getByRole('combobox', { name: 'Client to update' });
    await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();
    const reason = dialog.getByTestId('uhp-import-footer-reason');
    await expect(reason).toContainText('1 row needs attention: Choose the client to update');
    await dialog.getByTestId('uhp-import-footer-show').click();
    await expect(target).toBeFocused();
    await expect(row.getByTestId('uhp-import-row-action')).not.toBeFocused();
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

  // ---- PR3: spreadsheet tab (plan.md 13.3, 13.4) --------------------------------------------

  const CSV = 'contacts.csv';
  const SHEET_ROWS = [
    { name: 'Sheet Ada', phone: '0400 100 200', email: 'sheet.ada@example.com' },
    { name: 'Sheet Bo', phone: '', email: '' },
  ];

  /** The parse-sheet success shape: `columns` carry the header text that matched each field. */
  const sheetOk =
    (
      rows: Array<{ name: string; phone: string; email: string }>,
      ignoredColumns: Array<string> = []
    ): Stub =>
    () => ({
      status: 200,
      body: {
        data: {
          rows,
          columns: { name: 'Name', phone: 'Phone', email: 'Email' },
          ignoredColumns,
          skippedBlankRows: 0,
        },
      },
    });

  const sourceTab = (page: Page, name: 'Screenshots' | 'Spreadsheet') => {
    const dialog = page.getByTestId('uhp-import-dialog');
    return dialog.getByRole('tab', { name, exact: true });
  };
  const expectTabOn = (tab: Locator) => expect(tab).toHaveAttribute('data-state', /^(active|on)$/);

  const sheetUpload = (page: Page, name = CSV, mimeType = 'text/csv') =>
    page
      .getByTestId('uhp-import-dialog')
      .locator('input[type="file"]')
      .setInputFiles({ name, mimeType, buffer: Buffer.from('Name,Phone,Email\n') });

  async function openSpreadsheet(page: Page) {
    const dialog = await openDialog(page);
    await sourceTab(page, 'Spreadsheet').click();
    await expectTabOn(sourceTab(page, 'Spreadsheet'));
    return dialog;
  }

  test.describe('spreadsheet tab', () => {
    test('the tabs start on Screenshots, switch freely while empty, and lock once there is a file', async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, {
        extract: threeShots,
        parseSheet: [sheetOk(SHEET_ROWS)],
      });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await expectTabOn(sourceTab(page, 'Screenshots'));
      await expect(page.getByTestId('uhp-import-dropzone')).toBeVisible();
      const describedBy = await dialog.getAttribute('aria-describedby');
      const description = page.locator(`[id="${describedBy}"]`);
      const screenshotsDescription = await description.textContent();

      // Empty session: switching either way is allowed, and the copy follows the tab.
      await sourceTab(page, 'Spreadsheet').click();
      await expectTabOn(sourceTab(page, 'Spreadsheet'));
      await expect(dialog).toContainText(/csv/i);
      await expect(dialog).not.toContainText(/xlsx/i);
      await expect(dialog).toContainText(/5 MB/);
      await expect(dialog).toContainText(/50 contacts/);
      await expect(dialog.locator('input[type="file"]')).toHaveAttribute('accept', /\.csv/);
      await expect(dialog.locator('input[type="file"]')).not.toHaveAttribute(
        'accept',
        /xlsx|spreadsheetml/
      );
      await expect(dialog.locator('input[type="file"]')).not.toHaveAttribute('multiple', /.*/);
      expect(await description.textContent()).not.toBe(screenshotsDescription);
      await capture('import-sheet-tab-idle');
      await sourceTab(page, 'Screenshots').click();
      await expectTabOn(sourceTab(page, 'Screenshots'));
      await sourceTab(page, 'Spreadsheet').click();

      // Any file locks both tabs; the batch's importSource cannot change mid-session.
      await sheetUpload(page);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
      await expect(sourceTab(page, 'Screenshots')).toBeDisabled();
      await expect(sourceTab(page, 'Spreadsheet')).toBeDisabled();
      await expectTabOn(sourceTab(page, 'Spreadsheet'));
      expect(harness.extractCalls).toEqual([]);
      await capture('import-sheet-tabs-locked');
    });

    test('screenshot rows lock the tabs too, and a fresh dialog starts on Screenshots again', async ({
      page,
    }) => {
      await stubTracker(page, { extract: threeShots, parseSheet: [sheetOk(SHEET_ROWS)] });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.isNew]);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(1);
      await expect(sourceTab(page, 'Spreadsheet')).toBeDisabled();
      await expect(sourceTab(page, 'Screenshots')).toBeDisabled();

      // Close (discarding) and reopen: the other source is available again.
      await page.keyboard.press('Escape');
      await page
        .getByRole('dialog')
        .filter({ hasText: /discard unconfirmed/i })
        .getByRole('button', { name: 'Discard', exact: true })
        .click();
      await expect(page.getByTestId('uhp-import-dialog')).toHaveCount(0);
      await openDialog(page);
      await expectTabOn(sourceTab(page, 'Screenshots'));
      await expect(sourceTab(page, 'Spreadsheet')).toBeEnabled();
      await sourceTab(page, 'Spreadsheet').click();
      await sheetUpload(page);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
    });

    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 },
    ]) {
      test(`a parsed sheet shows its contacts and ignored columns, with no screenshot column or thumbnail (${viewport.name})`, async ({
        page,
        capture,
      }) => {
        const harness = await stubTracker(page, {
          extract: {},
          parseSheet: [sheetOk(SHEET_ROWS, ['Notes', 'Region'])],
        });
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.goto('/uhp/clients');
        const dialog = await openSpreadsheet(page);
        await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();

        await sheetUpload(page);
        await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
        expect(harness.parseSheetCalls).toBe(1);
        const status = dialog.getByTestId('uhp-import-sheet-status');
        await expect(status).toHaveAttribute('data-status', 'done');
        await expect(status).toContainText('2 contacts from contacts.csv');
        await expect(status).toContainText('Ignored columns: Notes, Region');

        // Rows are pre-filled and checked as soon as they load, with the defaults of a clean row.
        const ada = rowFor(page, SHEET_ROWS[0]?.name ?? '');
        await expect(ada).toBeVisible();
        await expect(ada).toHaveAttribute('data-check-state', 'checked');
        await expect(ada.getByTestId('uhp-import-row-action')).toContainText(/create/i);
        await expect(ada.locator(`input[value="${SHEET_ROWS[0]?.email}"]`)).toBeVisible();
        expect(harness.checkBodies.length).toBeGreaterThan(0);
        expect(harness.checkBodies.flat().map((row) => row.name)).toEqual(
          expect.arrayContaining(SHEET_ROWS.map((row) => row.name))
        );

        // No screenshot: no thumbnail, no column header, and nothing was staged for an image.
        await expect(dialog.getByTestId('uhp-import-row').locator('img')).toHaveCount(0);
        await expect(dialog.getByText('Screenshot', { exact: true })).toHaveCount(0);
        // One file per session: the drop zone no longer accepts another.
        await expect(dialog.locator('input[type="file"]')).toBeDisabled();
        await expect(dialog.getByTestId('uhp-import-confirm')).toHaveText('Import 2 contacts');

        if (viewport.name === 'mobile') {
          const overflow = await page.evaluate(() => ({
            page: document.documentElement.scrollWidth - innerWidth,
            dialog: (() => {
              const element = document.querySelector('[data-testid="uhp-import-dialog"]');
              return element ? element.scrollWidth - element.clientWidth : 0;
            })(),
          }));
          expect(overflow.page).toBeLessThanOrEqual(1);
          expect(overflow.dialog).toBeLessThanOrEqual(1);
          expect(await fieldLayout(ada)).toMatchObject({ stacked: true, sideBySide: false });
        } else {
          expect(await fieldLayout(ada)).toMatchObject({ sideBySide: true });
        }
        await capture(`import-sheet-parsed-${viewport.name}`);
      });
    }

    test('confirm sends importSource spreadsheet with no attachment uploads or probes, then Undo', async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, {
        extract: {},
        parseSheet: [sheetOk(SHEET_ROWS, ['Notes'])],
      });
      await page.goto('/uhp/clients');
      await expect(trackerRow(page, STRONG.name)).toHaveCount(1);
      const dialog = await openSpreadsheet(page);
      await sheetUpload(page);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
      const clientGetsBefore = harness.clientGets.length;

      await dialog.getByTestId('uhp-import-confirm').click();
      const panel = page.getByTestId('uhp-import-result');
      await expect(panel).toBeVisible();
      await expect(panel).toHaveAttribute('data-outcome', 'saved');
      await expectCount(panel, 'Created', 2);
      await expectCount(panel, 'Skipped', 0);
      await expectCount(panel, 'Conflicts', 0);

      expect(harness.commits).toHaveLength(1);
      const commit = harness.commits[0] as CommitBody;
      expect(commit.importSource).toBe('spreadsheet');
      expect(commit.batchId).toMatch(/^[0-9a-f-]{36}$/);
      expect(commit.defaults).toMatchObject({ status: 'Prospect', sourceName: '24FC' });
      expect(commit.rows).toHaveLength(2);
      const ada = commit.rows.find((row) => row.name === SHEET_ROWS[0]?.name);
      expect(ada).toMatchObject({
        action: 'create',
        phone: SHEET_ROWS[0]?.phone,
        email: SHEET_ROWS[0]?.email,
      });
      // The row key is a client-made uuid, not something the file supplied.
      expect(ada?.clientKey).toMatch(/^[0-9a-f-]{36}$/);

      // Spreadsheet rows have no screenshots: nothing uploads, and nothing is probed.
      await expect(trackerRow(page, SHEET_ROWS[0]?.name ?? '')).toHaveCount(1);
      expect(harness.attachmentUploads).toEqual([]);
      expect(harness.clientGets.slice(clientGetsBefore)).toEqual([]);
      await capture('import-sheet-result');

      await panel.getByTestId('uhp-import-undo').click();
      await expect(page.getByText('Removed 2 clients.', { exact: true })).toBeVisible();
      expect(harness.undoUrls).toEqual([commit.batchId]);
      await expect(trackerRow(page, SHEET_ROWS[0]?.name ?? '')).toHaveCount(0);
      await capture('import-sheet-undone');
    });

    test.describe('parse errors', () => {
      test.use({
        allowedResponses: [/^(400|429|500) POST \/api\/uhp\/clients\/import\/parse-sheet$/],
      });

      const errorCases = [
        {
          label: '400 with the server message',
          reply: {
            status: 400,
            body: { error: 'No name column found. Use a header such as Name, Phone, Email.' },
          },
          message: /No name column found\. Use a header such as Name, Phone, Email\./,
        },
        {
          label: '400 file limit',
          reply: {
            status: 400,
            body: { error: 'This file has more than 50 contacts. Split it and import each part.' },
          },
          message: /more than 50 contacts/,
        },
        {
          label: '429 with the wait',
          reply: {
            status: 429,
            body: { error: 'Too many requests. Please try again in 7 minutes.' },
          },
          message: /try again in 7 minutes/,
        },
        {
          label: '500 with a fallback message',
          reply: { status: 500, body: {} },
          message: /could not|try again|went wrong|unable/i,
        },
      ];

      for (const scenario of errorCases) {
        test(`${scenario.label}: shows the message and lets the user choose another file`, async ({
          page,
          capture,
        }) => {
          const harness = await stubTracker(page, {
            extract: {},
            parseSheet: [() => scenario.reply, sheetOk(SHEET_ROWS)],
          });
          await page.goto('/uhp/clients');
          const dialog = await openSpreadsheet(page);
          await sheetUpload(page, 'broken.csv');

          const status = dialog.getByTestId('uhp-import-sheet-status');
          await expect(status).toContainText(scenario.message);
          await expect(status).toContainText('Choose another file to try again.');
          await expect(status).toHaveAttribute('data-status', 'idle');
          // A file the server refused is not accepted input: the tabs stay unlocked.
          await expect(sourceTab(page, 'Screenshots')).toBeEnabled();
          await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
          await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();
          // A way out: the drop zone still takes a different file, and Confirm stays off.
          await expect(dialog.locator('input[type="file"]')).toBeEnabled();
          await capture(`import-sheet-error-${scenario.reply.status}`);

          await sheetUpload(page, CSV);
          await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
          expect(harness.parseSheetCalls).toBe(2);
          await expect(status).toHaveAttribute('data-status', 'done');
        });
      }
    });

    test('the tabs lock while a CSV is being read, and a failed read unlocks them again', async ({
      page,
    }) => {
      const reading = gate();
      await stubTracker(page, {
        extract: {},
        parseSheetGate: reading,
        parseSheet: [
          () => ({
            status: 429,
            body: { error: 'Too many requests. Please try again in 7 minutes.' },
          }),
        ],
      });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      await sheetUpload(page);
      const status = dialog.getByTestId('uhp-import-sheet-status');
      await expect(status).toHaveAttribute('data-status', 'reading');
      await expect(sourceTab(page, 'Screenshots')).toBeDisabled();
      await expect(sourceTab(page, 'Spreadsheet')).toBeDisabled();

      reading.open();
      await expect(status).toContainText('try again in 7 minutes');
      await expect(status).toHaveAttribute('data-status', 'idle');
      await expect(sourceTab(page, 'Screenshots')).toBeEnabled();
      await expect(sourceTab(page, 'Spreadsheet')).toBeEnabled();
      // There is no Retry for a CSV: the way forward is to choose another file.
      await expect(dialog.getByRole('button', { name: /^retry/i })).toHaveCount(0);
    });

    test('a wrong file type or a file over 5 MB is refused in the browser, before any upload', async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, { extract: {}, parseSheet: [sheetOk(SHEET_ROWS)] });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      const input = dialog.locator('input[type="file"]');

      await input.setInputFiles({
        name: 'notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Name\nAda\n'),
      });
      const sheetStatus = dialog.getByTestId('uhp-import-sheet-status');
      await expect(sheetStatus).toContainText(/\S/);
      await input.setInputFiles({
        name: 'huge.csv',
        mimeType: 'text/csv',
        buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 0x61),
      });
      await expect(sheetStatus).toContainText(/5 MB/i);
      expect(harness.parseSheetCalls).toBe(0);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
      // Nothing was accepted, so the source tabs stay unlocked.
      await expect(sourceTab(page, 'Screenshots')).toBeEnabled();
      await expect(sourceTab(page, 'Spreadsheet')).toBeEnabled();
      await capture('import-sheet-rejected-files');
    });

    test('closing with unconfirmed spreadsheet rows asks before discarding them', async ({
      page,
    }) => {
      const harness = await stubTracker(page, { extract: {}, parseSheet: [sheetOk(SHEET_ROWS)] });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      await sheetUpload(page);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
      await page.keyboard.press('Escape');
      const prompt = page.getByRole('dialog').filter({ hasText: /discard unconfirmed/i });
      await expect(prompt).toBeVisible();
      await prompt.getByRole('button', { name: 'Keep reviewing', exact: true }).click();
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
      await page.keyboard.press('Escape');
      await prompt.getByRole('button', { name: 'Discard', exact: true }).click();
      await expect(page.getByTestId('uhp-import-dialog')).toHaveCount(0);
      expect(harness.commits).toEqual([]);
      // Nothing about the file was kept in web storage.
      expect(
        await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))
      ).not.toContain('Sheet Ada');
    });
  });

  // ---- PR3: the three PR2 follow-ups folded in (plan.md 13.4) -------------------------------

  test.describe('follow-ups', () => {
    test.describe('uncertain retry', () => {
      // The lost commit reply is an aborted request; the page's console logs the failed load.
      test.use({
        allowedConsoleErrors: [RADIX_OR_ABORTED],
      });

      for (const kind of ['unchanged', 'alreadyImported'] as const) {
        test(`a retry that returns only ${kind} rows reports a save and still refreshes the tracker`, async ({
          page,
          capture,
        }) => {
          const savedEarlier = randomUUID();
          const harness = await stubTracker(page, {
            extract: {},
            parseSheet: [sheetOk([SHEET_ROWS[0] as (typeof SHEET_ROWS)[number]])],
            commitReplies: [
              // The first reply never arrives: the server may or may not have saved the batch.
              () => ({ status: 0, body: null }),
              (body) => ({
                status: 200,
                body: {
                  data: {
                    batchId: body.batchId,
                    created: [],
                    updated: [],
                    unchanged:
                      kind === 'unchanged'
                        ? [{ clientKey: body.rows[0]?.clientKey, id: savedEarlier }]
                        : [],
                    skipped: 0,
                    alreadyImported:
                      kind === 'alreadyImported'
                        ? [{ clientKey: body.rows[0]?.clientKey, id: savedEarlier }]
                        : [],
                    conflicts: [],
                    outreachLogged: true,
                  },
                },
              }),
            ],
          });
          await page.goto('/uhp/clients');
          const dialog = await openSpreadsheet(page);
          await sheetUpload(page);
          await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(1);
          await dialog.getByTestId('uhp-import-confirm').click();
          await expect.poll(() => harness.commits.length).toBe(1);
          await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(1);
          await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();
          const loadsBefore = harness.trackerLoads;

          await dialog.getByTestId('uhp-import-confirm').click();
          await expect.poll(() => harness.commits.length).toBe(2);
          expect(harness.commits[1]?.batchId).toBe(harness.commits[0]?.batchId);
          const panel = page.getByTestId('uhp-import-result');
          await expect(panel).toBeVisible();
          // Only confirmed facts: a client the server says an earlier attempt saved is "saved";
          // an unchanged row after an unknown outcome proves nothing, so it may have been saved.
          const heading = panel.getByRole('heading');
          if (kind === 'alreadyImported') {
            await expect(heading).toHaveText('Import saved');
            await expect(panel).toHaveAttribute('data-outcome', 'saved');
          } else {
            await expect(heading).toHaveText('Contacts may have been saved');
            await expect(heading).not.toHaveText(/no clients changed|nothing saved/i);
            await expect(panel).not.toHaveAttribute('data-outcome', 'saved');
          }
          await expect.poll(() => harness.trackerLoads).toBeGreaterThan(loadsBefore);
          expect(harness.attachmentUploads).toEqual([]);
          await capture(`import-sheet-uncertain-retry-${kind}`);
        });
      }
    });

    test.describe('uncertain commit, then a conflicts-only retry', () => {
      test.use({
        allowedConsoleErrors: [RADIX_OR_ABORTED],
      });

      test('does not claim a save, and says the contacts may have been saved', async ({
        page,
        capture,
      }) => {
        const harness = await stubTracker(page, {
          extract: {},
          parseSheet: [sheetOk([SHEET_ROWS[0] as (typeof SHEET_ROWS)[number]])],
          // The first reply never arrives; the retry finds only a conflict.
          commitReplies: [() => ({ status: 0, body: null }), conflictOnlyReply],
        });
        await page.goto('/uhp/clients');
        const dialog = await openSpreadsheet(page);
        await sheetUpload(page);
        await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(1);
        await dialog.getByTestId('uhp-import-confirm').click();
        await expect.poll(() => harness.commits.length).toBe(1);
        await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();
        const loadsBefore = harness.trackerLoads;

        await dialog.getByTestId('uhp-import-confirm').click();
        await expect.poll(() => harness.commits.length).toBe(2);
        const panel = page.getByTestId('uhp-import-result');
        await expect(panel).toBeVisible();
        // Never a confirmed-save heading: the earlier attempt's outcome is unknown.
        await expect(panel.getByRole('heading')).not.toHaveText(/^Import (partly )?saved$/);
        await expect(panel).not.toHaveAttribute('data-outcome', 'saved');
        await expect(panel).toContainText(/may have been saved/i);
        await expectCount(panel, 'Conflicts', 1);
        await expect.poll(() => harness.trackerLoads).toBeGreaterThan(loadsBefore);
        await capture('import-sheet-uncertain-conflicts-only');
      });
    });

    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 },
    ]) {
      test(`closing client details after a re-check removed Open existing focuses the row action (${viewport.name})`, async ({
        page,
      }) => {
        const gateRecheck = gate();
        const harness = await stubTracker(page, {
          extract: {},
          parseSheet: [sheetOk([{ name: STRONG.name, phone: '', email: STRONG.email }])],
          // First check: a strong match. The re-check (held) finds nothing.
          check: (rows, call) =>
            call === 0
              ? undefined
              : rows.map((row) => ({
                  clientKey: row.clientKey,
                  strength: null,
                  matches: [],
                  batchDuplicateOf: null,
                })),
          checkGates: [undefined, gateRecheck],
        });
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.goto('/uhp/clients');
        const dialog = await openSpreadsheet(page);
        await sheetUpload(page);
        const row = firstRow(page);
        await expect(row).toHaveAttribute('data-check-state', 'checked');
        const opener = row.getByRole('button', { name: `Open existing client ${STRONG.name}` });
        await expect(opener).toBeVisible();

        // Start a re-check, hold its reply, and open the client details meanwhile.
        await dialog.getByTestId('uhp-import-recheck').click();
        await expect.poll(() => harness.checkBodies.length).toBe(2);
        await opener.click();
        await expect.poll(() => harness.clientGets).toContain(STRONG.id);
        const detail = page.getByRole('dialog').filter({ hasText: STRONG.name }).last();
        await expect(detail.getByRole('heading', { name: STRONG.name })).toBeVisible();

        // The re-check lands behind the details and removes the match, so the opener is gone.
        gateRecheck.open();
        // Wait until the opener has really left the DOM (the details dialog hides it from the
        // accessibility tree, so match the markup), and only then close the details.
        await expect(
          row.locator(`button[aria-label="Open existing client ${STRONG.name}"]`)
        ).toHaveCount(0);
        await expect(detail).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(1);
        await expect(row).toHaveAttribute('data-check-state', 'checked');
        await expect(row.getByRole('button', { name: /^Open existing client/ })).toHaveCount(0);
        // Focus lands on a stable control in the row, not on the page body.
        await expect(row.getByTestId('uhp-import-row-action')).toBeFocused();
      });
    }

    test.describe('table semantics', () => {
      test('the desktop review grid is a table with column headers and rows', async ({
        page,
        capture,
      }) => {
        await stubTracker(page, {
          extract: threeShots,
          parseSheet: [sheetOk(SHEET_ROWS)],
        });
        await page.goto('/uhp/clients');

        // Screenshot import: six columns including the thumbnail.
        const dialog = await openDialog(page);
        await upload(page, [SHOTS.isNew, SHOTS.strong]);
        await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
        const table = dialog.getByRole('table');
        await expect(table).toHaveCount(1);
        const headers = table.getByRole('columnheader');
        await expect(headers).toContainText([
          'Action',
          'Name',
          'Phone',
          'Email',
          'Match',
          'Screenshot',
        ]);
        await expect(table.getByRole('row')).toHaveCount(3);
        await expect(
          table.getByRole('row').filter({ has: page.locator(`input[value="${NEW_CONTACT.name}"]`) })
        ).toHaveCount(1);
        await expect(
          table.getByRole('cell').filter({ has: page.getByTestId('uhp-import-row-action') })
        ).toHaveCount(2);
        await capture('import-table-semantics-screenshots');
      });

      test('a spreadsheet grid is a table without the Screenshot column', async ({
        page,
        capture,
      }) => {
        await stubTracker(page, { extract: {}, parseSheet: [sheetOk(SHEET_ROWS)] });
        await page.goto('/uhp/clients');
        const dialog = await openSpreadsheet(page);
        await sheetUpload(page);
        await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
        const table = dialog.getByRole('table');
        await expect(table).toHaveCount(1);
        await expect(table.getByRole('columnheader')).toContainText([
          'Action',
          'Name',
          'Phone',
          'Email',
          'Match',
        ]);
        await expect(table.getByRole('columnheader', { name: 'Screenshot' })).toHaveCount(0);
        await expect(table.getByRole('row')).toHaveCount(3);
        await capture('import-table-semantics-sheet');
      });

      test('at 390px the rows stay stacked cards', async ({ page }) => {
        await stubTracker(page, { extract: {}, parseSheet: [sheetOk(SHEET_ROWS)] });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/uhp/clients');
        const dialog = await openSpreadsheet(page);
        await sheetUpload(page);
        await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
        expect(await fieldLayout(firstRow(page))).toMatchObject({
          stacked: true,
          sideBySide: false,
        });
      });
    });
  });

  // ---- PR3 round-2 rules (plan 13.8): CSV only, refresh ordering, rejection vs retryable --------

  test.describe('CSV only', () => {
    test('an .xlsx file is refused in the browser with the wrong-type message, before any upload', async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, { extract: {}, parseSheet: [sheetOk(SHEET_ROWS)] });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      const input = dialog.locator('input[type="file"]');
      for (const file of [
        {
          name: 'contacts.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        { name: 'legacy.xls', mimeType: 'application/vnd.ms-excel' },
      ]) {
        await input.setInputFiles({ ...file, buffer: Buffer.from('PK\x03\x04') });
        const status = dialog.getByTestId('uhp-import-sheet-status');
        await expect(status).toContainText(/not supported/i);
        await expect(status).toHaveAttribute('data-status', 'idle');
        expect(harness.parseSheetCalls).toBe(0);
        // Rejected input never locks the tabs, and no row was created.
        await expect(sourceTab(page, 'Screenshots')).toBeEnabled();
        await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
      }
      await capture('import-sheet-xlsx-refused');
    });
  });

  // ---- Soft email validation: a doubtful email warns, it never blocks -----------------------------

  test.describe('soft email validation (CSV rows)', () => {
    const LOOSE_A = 'soft.a@example';
    const LOOSE_B = 'soft.b@example';
    const CLEAN = 'soft.clean@example.com';
    const SOFT_ROWS = [
      { name: 'Soft Aaa', phone: '', email: LOOSE_A },
      { name: 'Soft Clean', phone: '', email: CLEAN },
    ];
    const TWO_LOOSE = [
      { name: 'Soft Aaa', phone: '', email: LOOSE_A },
      { name: 'Soft Bbb', phone: '', email: LOOSE_B },
    ];

    const reviewRow = (dialog: Locator, index: number) =>
      dialog.getByTestId('uhp-import-row').nth(index);
    const emailInput = (row: Locator) => row.locator('input[type="email"]');
    const keepToggle = (row: Locator) => row.getByTestId('uhp-import-email-keep');

    /**
     * Rows with an over-long name or phone are left out of the duplicate check (the check route
     * would 400 on them), so they settle at `stale`; every other row is checked.
     */
    async function open(page: Page, rows: Array<{ name: string; phone: string; email: string }>) {
      const harness = await stubTracker(page, { extract: {}, parseSheet: [sheetOk(rows)] });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      await sheetUpload(page);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(rows.length);
      for (const [i, row] of rows.entries()) {
        const unchecked = row.name.length > 300 || row.phone.length > 30;
        await expect(reviewRow(dialog, i)).toHaveAttribute(
          'data-check-state',
          unchecked ? 'stale' : 'checked'
        );
      }
      return { harness, dialog };
    }

    test('CSV emails are cleaned when the rows are built, before any check', async ({ page }) => {
      const { dialog } = await open(page, [
        { name: 'Soft Messy', phone: '', email: ' MAILTO:<Soft.Messy@Example.COM>; other@x.com ' },
      ]);
      await expect(emailInput(reviewRow(dialog, 0))).toHaveValue('Soft.Messy@example.com');
      // Cleaned text that passes the strict check is not flagged.
      await expect(reviewRow(dialog, 0)).not.toHaveAttribute('data-email-state', /.+/);
      await expect(dialog.getByTestId('uhp-import-footer-reason')).toHaveCount(0);
    });

    test('a flagged email leaves Confirm enabled and the footer says how many emails need a look', async ({
      page,
      capture,
    }) => {
      const { dialog } = await open(page, SOFT_ROWS);
      const flagged = reviewRow(dialog, 0);
      await expect(flagged).toHaveAttribute('data-email-state', 'flagged');
      await expect(flagged).toContainText('Check the email address');
      await expect(keepToggle(flagged)).toHaveAttribute('aria-pressed', 'false');
      // The clean row has no warning and no toggle.
      await expect(keepToggle(reviewRow(dialog, 1))).toHaveCount(0);

      await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();
      const reason = dialog.getByTestId('uhp-import-footer-reason');
      await expect(reason).toHaveAttribute('data-reason-kind', 'email');
      await expect(reason).toContainText('1 email needs a look');
      await capture('import-soft-email-warning');
    });

    test('Show scrolls to and focuses the flagged email', async ({ page }) => {
      const { dialog } = await open(page, SOFT_ROWS);
      await dialog.getByTestId('uhp-import-footer-show').click();
      await expect(emailInput(reviewRow(dialog, 0))).toBeFocused();
    });

    test('Confirm asks once: the prompt says what is saved without an email, and Cancel changes nothing', async ({
      page,
      capture,
    }) => {
      const { harness, dialog } = await open(page, SOFT_ROWS);
      const confirm = dialog.getByTestId('uhp-import-confirm');
      await confirm.click();

      const prompt = page.getByTestId('uhp-import-email-confirm');
      await expect(prompt).toBeVisible();
      await expect(
        prompt.getByRole('heading', { name: 'Import with invalid emails?' })
      ).toBeVisible();
      await expect(prompt).toContainText(
        '1 contact will be saved without an email. Import anyway?'
      );
      // Nothing was approved, so the prompt has no "as typed" part.
      await expect(prompt).not.toContainText('as typed');
      await capture('import-soft-email-confirm');

      await prompt.getByTestId('uhp-import-email-confirm-cancel').click();
      await expect(prompt).toHaveCount(0);
      // Back in the review, exactly as it was: the email, the flag, no request sent.
      await expect(dialog).toBeVisible();
      await expect(emailInput(reviewRow(dialog, 0))).toHaveValue(LOOSE_A);
      await expect(reviewRow(dialog, 0)).toHaveAttribute('data-email-state', 'flagged');
      await expect(confirm).toBeFocused();
      expect(harness.commits).toHaveLength(0);
      await expect(page.getByTestId('uhp-import-result')).toHaveCount(0);
    });

    test('Import with the email not kept sends email: null and no approval flag', async ({
      page,
    }) => {
      const { harness, dialog } = await open(page, SOFT_ROWS);
      await dialog.getByTestId('uhp-import-confirm').click();
      await page
        .getByTestId('uhp-import-email-confirm')
        .getByTestId('uhp-import-email-confirm-import')
        .click();
      await expect(page.getByTestId('uhp-import-result')).toBeVisible();

      expect(harness.commits).toHaveLength(1);
      const rows = (harness.commits[0] as CommitBody).rows;
      const flagged = rows.find((row) => row.name === 'Soft Aaa') as CommitRow;
      const clean = rows.find((row) => row.name === 'Soft Clean') as CommitRow;
      expect(flagged).toMatchObject({ action: 'create', email: null });
      expect(flagged).not.toHaveProperty('emailApproved');
      expect(clean).toMatchObject({ action: 'create', email: CLEAN });
      expect(clean).not.toHaveProperty('emailApproved');
    });

    test('Keep this email toggles, drops the warning, and Import sends it as typed with emailApproved: true', async ({
      page,
      capture,
    }) => {
      const { harness, dialog } = await open(page, TWO_LOOSE);
      const kept = reviewRow(dialog, 0);
      await keepToggle(kept).click();
      await expect(keepToggle(kept)).toHaveAttribute('aria-pressed', 'true');
      await expect(kept).toHaveAttribute('data-email-state', 'approved');
      await expect(kept).not.toContainText('Check the email address');
      // One email is still unkept, so the footer counts only that one.
      await expect(dialog.getByTestId('uhp-import-footer-reason')).toContainText(
        '1 email needs a look'
      );

      await dialog.getByTestId('uhp-import-confirm').click();
      const prompt = page.getByTestId('uhp-import-email-confirm');
      await expect(prompt).toContainText('1 contact will be saved without an email');
      await expect(prompt).toContainText('1 approved email will be saved as typed');
      await capture('import-soft-email-confirm-approved');
      await prompt.getByTestId('uhp-import-email-confirm-import').click();
      await expect(page.getByTestId('uhp-import-result')).toBeVisible();

      expect(harness.commits).toHaveLength(1);
      const rows = (harness.commits[0] as CommitBody).rows;
      const approved = rows.find((row) => row.name === 'Soft Aaa') as CommitRow;
      const unkept = rows.find((row) => row.name === 'Soft Bbb') as CommitRow;
      expect(approved).toMatchObject({ action: 'create', email: LOOSE_A, emailApproved: true });
      expect(unkept).toMatchObject({ action: 'create', email: null });
      expect(unkept).not.toHaveProperty('emailApproved');
    });

    test('the toggle turns off again, and editing the email resets it', async ({ page }) => {
      const { dialog } = await open(page, SOFT_ROWS);
      const row = reviewRow(dialog, 0);
      await keepToggle(row).click();
      await expect(keepToggle(row)).toHaveAttribute('aria-pressed', 'true');
      await keepToggle(row).click();
      await expect(keepToggle(row)).toHaveAttribute('aria-pressed', 'false');
      await expect(row).toHaveAttribute('data-email-state', 'flagged');

      await keepToggle(row).click();
      await expect(keepToggle(row)).toHaveAttribute('aria-pressed', 'true');
      await emailInput(row).fill('soft.edited@example');
      // The approval belonged to the old text; the edited email is flagged again.
      await expect(row).toHaveAttribute('data-email-state', 'flagged');
      await expect(keepToggle(row)).toHaveAttribute('aria-pressed', 'false');
      await expect(row).toContainText('Check the email address');
    });

    test('an email the relaxed rule refuses offers no Keep toggle, and is saved without one', async ({
      page,
    }) => {
      const { harness, dialog } = await open(page, [
        { name: 'Soft Spaced', phone: '', email: 'soft.spaced@example' },
      ]);
      const row = reviewRow(dialog, 0);
      // Two @ signs: still flagged, and the server's relaxed rule would refuse it as well.
      await emailInput(row).fill('a@b@c');
      await expect(row).toHaveAttribute('data-email-state', 'flagged');
      await expect(keepToggle(row)).toHaveCount(0);
      await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();
      await dialog.getByTestId('uhp-import-confirm').click();
      await page.getByTestId('uhp-import-email-confirm-import').click();
      await expect(page.getByTestId('uhp-import-result')).toBeVisible();
      const sent = (harness.commits[0] as CommitBody).rows[0] as CommitRow;
      expect(sent).toMatchObject({ email: null });
      expect(sent).not.toHaveProperty('emailApproved');
    });

    // The duplicate check and the commit use the effective email: what will really be saved.
    const OWNER = {
      id: randomUUID(),
      name: 'Mock Email Owner',
      email: 'dup.owner@example',
      phone: null,
    };
    /** Mirrors the real check on email only: a strong match on a client, a duplicate in the batch. */
    const emailAwareCheck: HarnessOptions['check'] = (rows) => {
      const seen = new Map<string, string>();
      return rows.map((row) => {
        const email = row.email?.toLowerCase() ?? null;
        const owner = email === OWNER.email ? OWNER : null;
        const duplicateOf = email ? (seen.get(email) ?? null) : null;
        if (email && !seen.has(email)) seen.set(email, row.clientKey);
        return {
          clientKey: row.clientKey,
          strength: owner ? ('strong' as const) : null,
          matches: owner ? [{ ...owner }] : [],
          batchDuplicateOf: duplicateOf,
        };
      });
    };

    async function openWithEmailCheck(
      page: Page,
      rows: Array<{ name: string; phone: string; email: string }>
    ) {
      const harness = await stubTracker(page, {
        extract: {},
        parseSheet: [sheetOk(rows)],
        check: emailAwareCheck,
      });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      await sheetUpload(page);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(rows.length);
      await expect(reviewRow(dialog, 0)).toHaveAttribute('data-check-state', 'checked');
      return { harness, dialog };
    }

    test('a flagged, not-kept email is not matched on: no existing-client match, until Keep and a re-check', async ({
      page,
    }) => {
      const { harness, dialog } = await openWithEmailCheck(page, [
        { name: 'Soft Dup', phone: '', email: OWNER.email },
      ]);
      const row = reviewRow(dialog, 0);
      // The first check never carried the unkept email, so the owner is not matched.
      expect(harness.checkBodies[0]?.[0]?.email ?? null).toBeNull();
      await expect(row).toContainText('New contact');
      await expect(row).toHaveAttribute('data-choice', 'create');
      await expect(row.getByRole('button', { name: /^Open existing client/ })).toHaveCount(0);

      // Keep marks the row for re-check; the re-check then matches on the kept email.
      await keepToggle(row).click();
      await expect(row).toHaveAttribute('data-check-state', 'stale');
      await expect(row).toContainText('Needs re-check');
      await dialog.getByTestId('uhp-import-recheck').click();
      await expect(row).toHaveAttribute('data-check-state', 'checked');
      expect(harness.checkBodies).toHaveLength(2);
      expect(harness.checkBodies[1]?.[0]?.email).toBe(OWNER.email);
      await expect(row).toContainText('Phone or email already on file');
      await expect(
        row.getByRole('button', { name: `Open existing client ${OWNER.name}` })
      ).toBeVisible();
    });

    test('two rows sharing a flagged email are not duplicates unless both keep it', async ({
      page,
    }) => {
      const SHARED = 'shared.soft@example';
      const { harness, dialog } = await openWithEmailCheck(page, [
        { name: 'Soft Aaa', phone: '', email: SHARED },
        { name: 'Soft Bbb', phone: '', email: SHARED },
      ]);
      await expect(reviewRow(dialog, 1)).toHaveAttribute('data-check-state', 'checked');
      expect(harness.checkBodies[0]?.map((r) => r.email ?? null)).toEqual([null, null]);
      await expect(dialog.getByText(/^Duplicate of/)).toHaveCount(0);

      await keepToggle(reviewRow(dialog, 0)).click();
      await keepToggle(reviewRow(dialog, 1)).click();
      await expect(reviewRow(dialog, 1)).toHaveAttribute('data-check-state', 'stale');
      await dialog.getByTestId('uhp-import-recheck').click();
      await expect(reviewRow(dialog, 1)).toHaveAttribute('data-check-state', 'checked');
      expect(harness.checkBodies[1]?.map((r) => r.email)).toEqual([SHARED, SHARED]);
      await expect(reviewRow(dialog, 1)).toContainText('Duplicate of contact 1');
      await expect(reviewRow(dialog, 0)).not.toContainText('Duplicate of');
    });

    test('Keep stays reversible on a row that defaulted to Skip after a same-batch match', async ({
      page,
    }) => {
      const SHARED = 'shared.skip@example';
      const { harness, dialog } = await openWithEmailCheck(page, [
        { name: 'Soft Aaa', phone: '', email: SHARED },
        { name: 'Soft Bbb', phone: '', email: SHARED },
      ]);
      const second = reviewRow(dialog, 1);
      await expect(second).toHaveAttribute('data-check-state', 'checked');
      await keepToggle(reviewRow(dialog, 0)).click();
      await keepToggle(second).click();
      await dialog.getByTestId('uhp-import-recheck').click();
      await expect(second).toContainText('Duplicate of contact 1');
      // Its only action is now Skip, so the action control has nothing to offer ...
      await expect(second).toHaveAttribute('data-choice', 'skip');
      await expect(second.getByTestId('uhp-import-row-action')).toBeDisabled();
      // ... yet the toggle is still there, still pressed, and turns the email off again.
      await expect(keepToggle(second)).toBeVisible();
      await expect(keepToggle(second)).toHaveAttribute('aria-pressed', 'true');
      await keepToggle(second).click();
      await expect(keepToggle(second)).toHaveAttribute('aria-pressed', 'false');
      await expect(second).toHaveAttribute('data-check-state', 'stale');
      await dialog.getByTestId('uhp-import-recheck').click();
      await expect(second).toHaveAttribute('data-check-state', 'checked');
      expect(harness.checkBodies.at(-1)?.map((r) => r.email ?? null)).toEqual([SHARED, null]);
      await expect(second).toContainText('New contact');
      await expect(second).toHaveAttribute('data-choice', 'create');
    });

    test('Keep stays reversible on a row that defaulted to Skip after an existing-client match', async ({
      page,
    }) => {
      const { harness, dialog } = await openWithEmailCheck(page, [
        { name: 'Soft Dup', phone: '', email: OWNER.email },
      ]);
      const row = reviewRow(dialog, 0);
      await keepToggle(row).click();
      await dialog.getByTestId('uhp-import-recheck').click();
      await expect(row).toContainText('Phone or email already on file');
      await expect(row).toHaveAttribute('data-choice', 'skip');
      await expect(keepToggle(row)).toHaveAttribute('aria-pressed', 'true');
      await keepToggle(row).click();
      await expect(keepToggle(row)).toHaveAttribute('aria-pressed', 'false');
      await dialog.getByTestId('uhp-import-recheck').click();
      await expect(row).toHaveAttribute('data-check-state', 'checked');
      expect(harness.checkBodies.at(-1)?.[0]?.email ?? null).toBeNull();
      await expect(row).toContainText('New contact');
      await expect(row).toHaveAttribute('data-choice', 'create');
    });

    test('Import right after Keep re-checks first; a kept email that matches an existing client sends no commit', async ({
      page,
    }) => {
      const { harness, dialog } = await openWithEmailCheck(page, [
        { name: 'Soft Dup', phone: '', email: OWNER.email },
      ]);
      const row = reviewRow(dialog, 0);
      await expect(row).toHaveAttribute('data-choice', 'create');
      expect(harness.order).toEqual(['check']);

      await keepToggle(row).click();
      await expect(row).toHaveAttribute('data-check-state', 'stale');
      // Straight to Import, without pressing Re-check.
      await dialog.getByTestId('uhp-import-confirm').click();

      // The check runs again, with the kept email, and it found the owner ...
      await expect.poll(() => harness.checkBodies.length).toBe(2);
      expect(harness.checkBodies[1]?.[0]?.email).toBe(OWNER.email);
      await expect(row).toHaveAttribute('data-check-state', 'checked');
      await expect(row).toContainText('Phone or email already on file');
      await expect(row).toHaveAttribute('data-choice', 'skip');
      // ... so the row is back with the user: nothing was saved on the old "New contact" answer.
      await expect(page.getByTestId('uhp-import-result')).toHaveCount(0);
      await expect(page.getByTestId('uhp-import-email-confirm')).toHaveCount(0);
      await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();
      expect(harness.order).toEqual(['check', 'check']);
      expect(harness.commits).toHaveLength(0);
    });

    test('Import right after Keep, when the re-check changes nothing, checks first and then saves', async ({
      page,
    }) => {
      const { harness, dialog } = await openWithEmailCheck(page, [
        { name: 'Soft Aaa', phone: '', email: LOOSE_A },
      ]);
      const row = reviewRow(dialog, 0);
      await keepToggle(row).click();
      await expect(row).toHaveAttribute('data-check-state', 'stale');
      await dialog.getByTestId('uhp-import-confirm').click();
      await expect(page.getByTestId('uhp-import-result')).toBeVisible();

      // The sequence is check, check, commit: never a commit before the re-check answered.
      expect(harness.order).toEqual(['check', 'check', 'commit']);
      expect(harness.checkBodies[1]?.[0]?.email).toBe(LOOSE_A);
      expect(harness.commits).toHaveLength(1);
      expect((harness.commits[0] as CommitBody).rows[0]).toMatchObject({
        action: 'create',
        email: LOOSE_A,
        emailApproved: true,
      });
    });

    test('the commit carries the same effective email the check used', async ({ page }) => {
      const { harness, dialog } = await openWithEmailCheck(page, [
        { name: 'Soft Aaa', phone: '', email: LOOSE_A },
        { name: 'Soft Bbb', phone: '', email: LOOSE_B },
      ]);
      await expect(reviewRow(dialog, 1)).toHaveAttribute('data-check-state', 'checked');
      await keepToggle(reviewRow(dialog, 0)).click();
      await dialog.getByTestId('uhp-import-recheck').click();
      await expect(reviewRow(dialog, 1)).toHaveAttribute('data-check-state', 'checked');
      await dialog.getByTestId('uhp-import-confirm').click();
      await page.getByTestId('uhp-import-email-confirm-import').click();
      await expect(page.getByTestId('uhp-import-result')).toBeVisible();

      const lastCheck = harness.checkBodies.at(-1) ?? [];
      const rows = (harness.commits[0] as CommitBody).rows;
      for (const name of ['Soft Aaa', 'Soft Bbb']) {
        const checked = lastCheck.find((r) => r.name === name)?.email ?? null;
        expect(rows.find((r) => r.name === name)?.email ?? null, name).toBe(checked);
      }
      expect(rows.find((r) => r.name === 'Soft Aaa')).toMatchObject({
        email: LOOSE_A,
        emailApproved: true,
      });
    });

    test('Confirm while the prompt is open: pasting an image starts no extraction', async ({
      page,
    }) => {
      const harness = await stubTracker(page, {
        extract: {
          [SHOTS.softA]: okContact({ name: 'Soft Shot A', phone: null, email: LOOSE_A }),
          [SHOTS.pastedOpen]: okContact({ name: 'Pasted While Open', phone: null, email: null }),
          [SHOTS.pastedLater]: okContact({ name: 'Pasted Later', phone: null, email: null }),
        },
      });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.softA]);
      await expect(firstRow(page)).toHaveAttribute('data-check-state', 'checked');
      await dialog.getByTestId('uhp-import-confirm').click();
      const prompt = page.getByTestId('uhp-import-email-confirm');
      await expect(prompt).toBeVisible();

      await pasteImage(prompt, SHOTS.pastedOpen);
      await prompt.getByTestId('uhp-import-email-confirm-cancel').click();
      await expect(prompt).toHaveCount(0);
      // Control: the same paste on the review itself does extract, so the case above is not vacuous.
      await pasteImage(dialog, SHOTS.pastedLater);
      await expect.poll(() => harness.extractCalls).toContain(SHOTS.pastedLater);
      expect(harness.extractCalls).not.toContain(SHOTS.pastedOpen);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
    });

    test('activating Import twice while the commit is pending sends one request', async ({
      page,
    }) => {
      const release = gate();
      const harness = await stubTracker(page, {
        extract: {},
        parseSheet: [sheetOk(SOFT_ROWS)],
        commitGates: [release],
      });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      await sheetUpload(page);
      await expect(reviewRow(dialog, 1)).toHaveAttribute('data-check-state', 'checked');
      await dialog.getByTestId('uhp-import-confirm').click();
      const importButton = page.getByTestId('uhp-import-email-confirm-import');
      // Two activations in the same task, before React can re-render.
      await importButton.evaluate((button: HTMLElement) => {
        button.click();
        button.click();
      });
      await expect.poll(() => harness.commits.length).toBe(1);
      release.open();
      await expect(page.getByTestId('uhp-import-result')).toBeVisible();
      expect(harness.commits).toHaveLength(1);
    });

    test('no screenshot can be added while the prompt is open or the commit is pending', async ({
      page,
    }) => {
      const releaseCommit = gate();
      const harness = await stubTracker(page, {
        extract: {
          [SHOTS.softA]: okContact({ name: 'Soft Shot A', phone: null, email: LOOSE_A }),
          [SHOTS.pastedLater]: okContact({ name: 'Added Later', phone: null, email: null }),
        },
        commitGates: [releaseCommit],
      });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      // `setInputFiles` fires change events even on a disabled input, which no user can do, so
      // the guard is asserted on the control itself.
      const fileInput = dialog.locator('input[type="file"]');
      await upload(page, [SHOTS.softA]);
      await expect(firstRow(page)).toHaveAttribute('data-check-state', 'checked');
      await expect(fileInput).toBeEnabled();

      await dialog.getByTestId('uhp-import-confirm').click();
      const prompt = page.getByTestId('uhp-import-email-confirm');
      await expect(prompt).toBeVisible();
      await expect(fileInput).toBeDisabled();

      await prompt.getByTestId('uhp-import-email-confirm-import').click();
      await expect.poll(() => harness.commits.length).toBe(1);
      await expect(fileInput).toBeDisabled();
      releaseCommit.open();
      await expect(page.getByTestId('uhp-import-result')).toBeVisible();
      expect((harness.commits[0] as CommitBody).rows.map((r) => r.name)).toEqual(['Soft Shot A']);

      // Cancelling the prompt hands the input back (checked on a fresh review below).
      expect(harness.extractCalls).toEqual([SHOTS.softA]);
    });

    test('cancelling the prompt makes the file input usable again', async ({ page }) => {
      const harness = await stubTracker(page, {
        extract: {
          [SHOTS.softA]: okContact({ name: 'Soft Shot A', phone: null, email: LOOSE_A }),
          [SHOTS.pastedLater]: okContact({ name: 'Added Later', phone: null, email: null }),
        },
      });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.softA]);
      await expect(firstRow(page)).toHaveAttribute('data-check-state', 'checked');
      await dialog.getByTestId('uhp-import-confirm').click();
      const prompt = page.getByTestId('uhp-import-email-confirm');
      await expect(dialog.locator('input[type="file"]')).toBeDisabled();
      await prompt.getByTestId('uhp-import-email-confirm-cancel').click();
      await expect(dialog.locator('input[type="file"]')).toBeEnabled();
      await upload(page, [SHOTS.pastedLater]);
      await expect.poll(() => harness.extractCalls).toContain(SHOTS.pastedLater);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
    });

    // Each blocking problem keeps Confirm disabled and the footer names that exact problem.
    for (const scenario of [
      {
        name: 'a missing name',
        rows: [{ name: 'Soft Gone', phone: '', email: LOOSE_A }],
        edit: async (row: Locator) => row.locator('input[type="text"]').first().fill(''),
        text: '1 row needs attention: Add a name',
        focus: (row: Locator) => row.locator('input[type="text"]').first(),
      },
      {
        name: 'a long name',
        rows: [{ name: 'N'.repeat(301), phone: '', email: '' }],
        edit: async () => undefined,
        text: '1 row needs attention: Name is too long',
        focus: (row: Locator) => row.locator('input[type="text"]').first(),
      },
      {
        name: 'a long phone',
        rows: [{ name: 'Soft Phone', phone: '1'.repeat(31), email: '' }],
        edit: async () => undefined,
        text: '1 row needs attention: Phone number is too long',
        focus: (row: Locator) => row.locator('input[type="text"]').nth(1),
      },
    ]) {
      test(`${scenario.name} keeps Confirm disabled, names the problem, and Show focuses it`, async ({
        page,
      }) => {
        const { harness, dialog } = await open(page, scenario.rows);
        const row = reviewRow(dialog, 0);
        await scenario.edit(row);
        const confirm = dialog.getByTestId('uhp-import-confirm');
        await expect(confirm).toBeDisabled();
        const reason = dialog.getByTestId('uhp-import-footer-reason');
        await expect(reason).toHaveAttribute('data-reason-kind', 'problem');
        await expect(reason).toHaveText(new RegExp(`^\\s*${scenario.text}\\s*Show\\s*$`));
        await dialog.getByTestId('uhp-import-footer-show').click();
        await expect(scenario.focus(row)).toBeFocused();
        // A forced click on the disabled button still sends nothing and opens no prompt.
        await confirm.click({ force: true });
        await expect(page.getByTestId('uhp-import-email-confirm')).toHaveCount(0);
        expect(harness.commits).toHaveLength(0);
      });
    }

    test('a blocking problem wins over a flagged email in the footer, and counts the rows', async ({
      page,
    }) => {
      const { dialog } = await open(page, [
        { name: 'Soft Aaa', phone: '', email: LOOSE_A },
        { name: 'Soft NoPhone', phone: '1'.repeat(31), email: '' },
        { name: 'Soft Long', phone: '2'.repeat(31), email: '' },
      ]);
      await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();
      const reason = dialog.getByTestId('uhp-import-footer-reason');
      await expect(reason).toHaveAttribute('data-reason-kind', 'problem');
      await expect(reason).toContainText('2 rows need attention: Phone number is too long');
      await expect(reason).not.toContainText('email');
      // Show goes to the first problem row (the second row), not the flagged email.
      await dialog.getByTestId('uhp-import-footer-show').click();
      await expect(reviewRow(dialog, 1).locator('input[type="text"]').nth(1)).toBeFocused();
    });

    test('fixing the last blocking problem enables Confirm and leaves the email warning', async ({
      page,
    }) => {
      const { dialog } = await open(page, [
        { name: 'Soft Aaa', phone: '', email: LOOSE_A },
        { name: 'Soft Phone', phone: '1'.repeat(31), email: '' },
      ]);
      await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();
      await reviewRow(dialog, 1).locator('input[type="text"]').nth(1).fill('0411 222 333');
      await expect(dialog.getByTestId('uhp-import-confirm')).toBeEnabled();
      await expect(dialog.getByTestId('uhp-import-footer-reason')).toHaveAttribute(
        'data-reason-kind',
        'email'
      );
    });
  });

  test.describe('refresh ordering after an uncertain commit', () => {
    test.use({ allowedConsoleErrors: [RADIX_OR_ABORTED] });
    const SAVED = SHEET_ROWS[0] as (typeof SHEET_ROWS)[number];

    /** An uncertain first commit, then a retry that confirms the client was saved earlier. */
    async function uncertainThenRetry(
      page: Page,
      listGates: Record<number, Gate>,
      extra: Partial<HarnessOptions> = {}
    ) {
      const savedId = randomUUID();
      const harness: Harness = await stubTracker(page, {
        extract: {},
        parseSheet: [sheetOk([SAVED])],
        listGates,
        ...extra,
        commitReplies: [
          () => ({ status: 0, body: null }),
          (body) => {
            // The server had saved it: the list now holds the client.
            harness.trackerClients.unshift({
              id: savedId,
              name: SAVED.name,
              email: SAVED.email,
              phone: SAVED.phone,
            });
            return {
              status: 200,
              body: {
                data: {
                  batchId: body.batchId,
                  created: [],
                  updated: [],
                  unchanged: [],
                  skipped: 0,
                  alreadyImported: [{ clientKey: body.rows[0]?.clientKey, id: savedId }],
                  conflicts: [],
                  outreachLogged: true,
                },
              },
            };
          },
        ],
      });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      await sheetUpload(page);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(1);
      return { harness, dialog };
    }

    test('an older list response that arrives last does not overwrite the newer one', async ({
      page,
      capture,
    }) => {
      const older = gate();
      // Load 0 is the page; load 1 is the refresh after the uncertain commit (held).
      const { harness, dialog } = await uncertainThenRetry(page, { 1: older });
      const confirm = dialog.getByTestId('uhp-import-confirm');
      await confirm.click();
      await expect.poll(() => harness.trackerLoads).toBe(2);
      await expect(confirm).toBeEnabled();

      // The retry confirms the save, and its refresh (load 2) answers at once, with the client.
      await confirm.click();
      await expect.poll(() => harness.commits.length).toBe(2);
      await expect(trackerRow(page, SAVED.name)).toHaveCount(1);
      await expect.poll(() => harness.listServed).toContain(2);

      // Now the older, stale response arrives last. It must not remove the client.
      older.open();
      await expect.poll(() => harness.listServed).toContain(1);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
      await expect(trackerRow(page, SAVED.name)).toHaveCount(1);
      await expect(trackerRow(page, STRONG.name)).toHaveCount(1);
      await capture('import-refresh-order');
    });

    test('completion is shown only after the latest refresh has succeeded', async ({ page }) => {
      const latest = gate();
      // Load 1: after the uncertain commit (answers at once). Load 2: after the retry (held).
      const { harness, dialog } = await uncertainThenRetry(page, { 2: latest });
      const confirm = dialog.getByTestId('uhp-import-confirm');
      await confirm.click();
      await expect.poll(() => harness.trackerLoads).toBe(2);
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect.poll(() => harness.trackerLoads).toBe(3);

      // The retry's refresh is still in flight: the panel says so, and does not claim it is done.
      const panel = page.getByTestId('uhp-import-result');
      await expect(panel).toBeVisible();
      await expect(panel).toContainText('The tracker list is refreshing');
      await expect(panel).not.toContainText('has been refreshed');
      await expect(trackerRow(page, SAVED.name)).toHaveCount(0);

      latest.open();
      await expect.poll(() => harness.listServed).toContain(2);
      await expect(panel).not.toContainText('The tracker list is refreshing');
      await expect(trackerRow(page, SAVED.name)).toHaveCount(1);
    });

    test.use({
      allowedConsoleErrors: [RADIX_OR_ABORTED],
      allowedResponses: [/^500 GET \/api\/uhp\/clients$/],
    });

    test('a failed latest refresh says the list could not be refreshed', async ({
      page,
      capture,
    }) => {
      // Load 0 is the page, 1 the refresh after the uncertain commit, 2 the retry's (fails).
      const { harness, dialog } = await uncertainThenRetry(page, {}, { listFail: [2] });
      const confirm = dialog.getByTestId('uhp-import-confirm');
      await confirm.click();
      await expect.poll(() => harness.trackerLoads).toBe(2);
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect.poll(() => harness.listServed).toContain(2);
      const panel = page.getByTestId('uhp-import-result');
      await expect(panel).toContainText(
        'The tracker list could not be refreshed; reload the page and check it'
      );
      await expect(panel).not.toContainText('has been refreshed');
      await capture('import-refresh-failed');
    });

    test('a refresh superseded by a newer one is not reported as a failure', async ({ page }) => {
      const older = gate();
      // The older refresh (load 1) is held and then fails; the newer one (load 2) succeeds first.
      const { harness, dialog } = await uncertainThenRetry(page, { 1: older }, { listFail: [1] });
      const confirm = dialog.getByTestId('uhp-import-confirm');
      await confirm.click();
      await expect.poll(() => harness.trackerLoads).toBe(2);
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect.poll(() => harness.listServed).toContain(2);
      const panel = page.getByTestId('uhp-import-result');
      await expect(panel).toContainText('has been refreshed');

      older.open();
      await expect.poll(() => harness.listServed).toContain(1);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
      await expect(panel).not.toContainText('could not be refreshed');
      await expect(panel).toContainText('has been refreshed');
      await expect(trackerRow(page, SAVED.name)).toHaveCount(1);
    });
  });

  test.describe('an undo with no answer', () => {
    test.use({
      allowedConsoleErrors: [RADIX_OR_ABORTED],
      allowedResponses: [/^500 GET \/api\/uhp\/clients$/],
    });

    for (const scenario of [
      { name: 'refreshes the list', listFail: [] as Array<number>, text: /has been refreshed/ },
      {
        name: 'cannot refresh the list',
        listFail: [2],
        text: /could not be refreshed; reload the page and check it/,
      },
    ]) {
      test(`says the import may have been undone, and the list ${scenario.name}`, async ({
        page,
        capture,
      }) => {
        // Load 0 is the page, 1 follows the commit, 2 follows the unanswered undo.
        const harness = await stubTracker(page, {
          extract: {},
          parseSheet: [sheetOk(SHEET_ROWS)],
          undoAbort: true,
          listFail: scenario.listFail,
        });
        await page.goto('/uhp/clients');
        const dialog = await openSpreadsheet(page);
        await sheetUpload(page);
        await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(2);
        await dialog.getByTestId('uhp-import-confirm').click();
        const panel = page.getByTestId('uhp-import-result');
        await expect(panel).toHaveAttribute('data-outcome', 'saved');
        await panel.getByTestId('uhp-import-undo').click();
        await expect.poll(() => harness.undoUrls.length).toBe(1);

        await expect(panel).toContainText(
          'No answer came back, so the import may have been undone.'
        );
        await expect(panel).toContainText(scenario.text);
        await expect(panel).toContainText('before trying again');
        await capture(
          `import-undo-no-answer-${scenario.listFail.length ? 'refresh-failed' : 'ok'}`
        );
      });
    }
  });

  test.describe('a refused file is a rejection; a failed read is retryable', () => {
    test.use({
      allowedResponses: [/^(400|429|502) POST \/api\/uhp\/clients\/extract-contact$/],
      allowedConsoleErrors: [RADIX_OR_ABORTED],
    });

    const fileStatus = (page: Page, name: string) =>
      page
        .getByTestId('uhp-import-dialog')
        .getByTestId('uhp-import-file-status')
        .filter({ hasText: name });
    const expectLocked = async (page: Page) => {
      await expect(sourceTab(page, 'Spreadsheet')).toBeDisabled();
      await expect(sourceTab(page, 'Screenshots')).toBeDisabled();
    };

    test('a zero-byte PNG is refused in the browser: no extraction call, no Retry, tabs unlocked', async ({
      page,
      capture,
    }) => {
      const harness = await stubTracker(page, { extract: {} });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await dialog
        .locator('input[type="file"]')
        .setInputFiles({ name: 'empty.png', mimeType: 'image/png', buffer: Buffer.alloc(0) });
      const status = fileStatus(page, 'empty.png');
      await expect(status).toHaveAttribute('data-status', 'rejected');
      await expect(status.getByRole('button', { name: /retry/i })).toHaveCount(0);
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
      await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();
      await expect(sourceTab(page, 'Screenshots')).toBeEnabled();
      await expect(sourceTab(page, 'Spreadsheet')).toBeEnabled();
      expect(harness.extractCalls).toEqual([]);
      await capture('import-empty-png-refused');
    });

    for (const failure of [
      {
        name: '400',
        reply: () => ({ status: 400, body: { error: 'No image provided' } }),
        text: /no image provided/i,
      },
      {
        name: '429',
        reply: () => ({
          status: 429,
          body: { error: 'Too many requests. Please try again in 7 minutes.' },
        }),
        text: /try again in 7 minutes/,
      },
      {
        name: '502',
        reply: () => ({
          status: 502,
          body: { error: 'Could not read the screenshot. Enter the details manually.' },
        }),
        text: /could not read the screenshot/i,
      },
      { name: 'network failure', reply: () => ({ status: 0, body: null }), text: /\S/ },
    ]) {
      test(`a ${failure.name} on a screenshot keeps the file, its Retry and the lock`, async ({
        page,
        capture,
      }) => {
        await stubTracker(page, { extract: { [SHOTS.flaky]: failure.reply } });
        await page.goto('/uhp/clients');
        const dialog = await openDialog(page);
        await upload(page, [SHOTS.flaky]);
        const status = fileStatus(page, SHOTS.flaky);
        await expect(status).toContainText(failure.text);
        await expect(status.getByRole('button', { name: /retry/i })).toBeVisible();
        await expect(dialog.getByTestId('uhp-import-confirm')).toBeDisabled();
        await expectLocked(page);
        await capture(`import-${failure.name.replace(' ', '-')}-keeps-lock`);
      });
    }

    test("a staging failure shows staging's own message, for a screenshot", async ({ page }) => {
      await stubTracker(page, {
        extract: {},
        staging: () => ({
          status: 429,
          body: { error: 'Too many requests. Please try again in 5 minutes.' },
        }),
      });
      await page.goto('/uhp/clients');
      const dialog = await openDialog(page);
      await upload(page, [SHOTS.flaky]);
      await expect(fileStatus(page, SHOTS.flaky)).toContainText('try again in 5 minutes');
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
    });

    test("a staging failure shows staging's own message, for a CSV", async ({ page }) => {
      await stubTracker(page, {
        extract: {},
        parseSheet: [sheetOk(SHEET_ROWS)],
        staging: () => ({
          status: 429,
          body: { error: 'Too many requests. Please try again in 5 minutes.' },
        }),
      });
      await page.goto('/uhp/clients');
      const dialog = await openSpreadsheet(page);
      await sheetUpload(page);
      const status = dialog.getByTestId('uhp-import-sheet-status');
      await expect(status).toContainText('try again in 5 minutes');
      await expect(dialog.getByTestId('uhp-import-row')).toHaveCount(0);
      // A failed CSV read is not accepted input: the tabs are free again.
      await expect(sourceTab(page, 'Screenshots')).toBeEnabled();
    });
  });
});
