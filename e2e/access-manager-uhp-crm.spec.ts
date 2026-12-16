import type { Locator, Page } from '@playwright/test';
import { expect, expectNoA11yViolations, test } from './fixtures';

/**
 * ui-mocked: the UHP and CRM access managers (multi-scope, no flags) on the shared
 * `AccessManagerDialog`. The people view (GET ?view=people), the save (PUT) and the directory are
 * stubbed, so these specs prove the UI and the exact request it sends. The set RPCs, their 409/422/
 * 42501 results and the eligibility trigger are proven by tests/rls/uhp-crm-access-grants-set.rls.test.ts,
 * the route tests, and e2e/integration/access-manager-uhp.spec.ts.
 *
 * The UHP pages are gated on the server (`requireUhpModule`), so this spec is listed in
 * `realAuthSpecs`: it signs in with a seeded account and stubs every API the page reads.
 */

const ALEX = '10000000-0000-4000-8000-000000000001';
const CASEY = '10000000-0000-4000-8000-000000000002';
const JORDAN = '10000000-0000-4000-8000-000000000003';
const SAM = '10000000-0000-4000-8000-000000000004';
const RILEY = '10000000-0000-4000-8000-000000000005';
const EMPTY_VERSION = 'd41d8cd98f00b204e9800998ecf8427e';
const ALEX_VERSION = 'a1'.repeat(16);
const CASEY_VERSION = 'c3'.repeat(16);
const NEW_VERSION = 'e5'.repeat(16);

interface AdapterConfig {
  key: string;
  /** The page that renders the manager button. */
  path: string;
  button: string;
  title: string;
  /** Toast subject. */
  subject: string;
  /** The subject mid-sentence; acronyms keep their capitals (the adapter's `inlineSubject`). */
  inlineSubject: string;
  accessGrantsPath: string;
  /** A request the page itself makes after hydration; waiting for it makes the first click land. */
  hydrationUrl: string;
  noun: { singular: string; plural: string };
  scopes: Array<{ id: string; label: string }>;
}

const ADAPTERS: AdapterConfig[] = [
  {
    key: 'UHP',
    path: '/uhp/reminders',
    button: 'Manage access',
    title: 'Manage UHP access',
    subject: 'UHP access',
    inlineSubject: 'UHP access',
    accessGrantsPath: '/api/uhp/access-grants',
    hydrationUrl: '/api/uhp/reminders',
    noun: { singular: 'area', plural: 'areas' },
    scopes: [
      { id: 'client_tracker', label: 'Outreach Tracker' },
      { id: 'portal_reminders', label: 'Portal Reminders' },
      { id: 'volume_points', label: 'Volume Points' },
    ],
  },
  {
    key: 'CRM',
    path: '/admin/crm',
    button: 'Manage CRM access',
    title: 'Manage CRM access',
    subject: 'CRM access',
    inlineSubject: 'CRM access',
    accessGrantsPath: '/api/crm/access-grants',
    hydrationUrl: '/api/crm/sfo',
    noun: { singular: 'tracker', plural: 'trackers' },
    scopes: [
      { id: 'meta_leads', label: 'Meta Leads' },
      { id: 'google_ads_leads', label: 'Google Ads Leads' },
      { id: 'sn_tech_inquiries', label: 'SN Tech Inquiries' },
    ],
  },
];

interface StubPerson {
  userId: string;
  fullName: string;
  email: string;
  avatarUrl: null;
  role: string;
  position: string;
  departmentName: string;
  version: string;
  grants: Array<{ scopeId: string }>;
}

function person(userId: string, fullName: string, version: string, scopeIds: string[]): StubPerson {
  return {
    userId,
    fullName,
    email: `${fullName.toLowerCase().replace(' ', '.')}@example.com`,
    avatarUrl: null,
    role: 'employee',
    position: 'Coordinator',
    departmentName: 'Digital Marketing',
    version,
    grants: scopeIds.map((scopeId) => ({ scopeId })),
  };
}

function directoryEntry(userId: string, fullName: string, departmentName: string) {
  const [firstName = '', lastName = ''] = fullName.split(' ');
  return {
    user_id: userId,
    employee_id: null,
    avatar_url: null,
    full_name: fullName,
    first_name: firstName,
    last_name: lastName,
    role: 'employee',
    position: 'Coordinator',
    department_name: departmentName,
    status: 'active',
    email: `${fullName.toLowerCase().replace(' ', '.')}@example.com`,
  };
}

interface PutBody {
  userId: string;
  expectedVersion: string;
  scopes: string[];
}

/** `'ok'` applies the change to the stubbed server; anything else is sent as the response. */
type PutHandler = (body: PutBody) => { status: number; json: unknown } | 'ok';

interface Stub {
  puts: PutBody[];
  /** Every directory request URL the picker made. */
  directoryUrls: string[];
  gets: () => number;
  /** Changes what the next GET serves (another admin's change). */
  setPeople: (people: StubPerson[]) => void;
  /** Holds every people GET until the returned function is called. */
  holdGets: () => () => void;
}

async function installStub(
  page: Page,
  adapter: AdapterConfig,
  options: {
    /** The directory, one array per page. */
    directory: Array<Array<ReturnType<typeof directoryEntry>>>;
    onPut?: PutHandler;
  }
): Promise<Stub> {
  const [first, second] = adapter.scopes.map((scope) => scope.id) as [string, string, string];
  let current: StubPerson[] = [
    person(ALEX, 'Alex Rivera', ALEX_VERSION, [first, second]),
    person(CASEY, 'Casey Morgan', CASEY_VERSION, [adapter.scopes[2]?.id ?? first]),
  ];
  const puts: PutBody[] = [];
  const directoryUrls: string[] = [];
  let getCount = 0;
  let gate: Promise<void> | null = null;

  // The host pages' own data, empty: only the manager button on them matters here.
  await page.route(/\/api\/uhp\/reminders(\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      json: { data: { timezone: 'Asia/Manila', deliveryTime: '09:00', definitions: [], runs: [] } },
    })
  );
  await page.route(/\/api\/crm\/(sfo|tech)(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { data: [] } })
  );

  await page.route(/\/api\/directory\?/, (route) => {
    const url = new URL(route.request().url());
    directoryUrls.push(route.request().url());
    const requested = Number(url.searchParams.get('page') ?? '1');
    return route.fulfill({
      status: 200,
      json: {
        data: options.directory[requested - 1] ?? [],
        pagination: {
          total: options.directory.flat().length,
          page: requested,
          pageSize: 100,
          totalPages: options.directory.length,
        },
      },
    });
  });

  await page.route(
    new RegExp(`${adapter.accessGrantsPath.replaceAll('/', '\\/')}(\\?.*)?$`),
    async (route) => {
      const request = route.request();
      if (request.method() === 'GET') {
        getCount += 1;
        if (gate) await gate;
        await route.fulfill({
          status: 200,
          json: { data: { scopes: adapter.scopes, people: current } },
        });
        return;
      }
      if (request.method() === 'PUT') {
        const body = request.postDataJSON() as PutBody;
        puts.push(body);
        const outcome = options.onPut ? options.onPut(body) : 'ok';
        if (outcome !== 'ok') {
          await route.fulfill({ status: outcome.status, json: outcome.json });
          return;
        }
        const entry = options.directory.flat().find((item) => item.user_id === body.userId);
        const existing = current.find((candidate) => candidate.userId === body.userId);
        const saved = existing
          ? {
              ...existing,
              version: NEW_VERSION,
              grants: body.scopes.map((scopeId) => ({ scopeId })),
            }
          : person(body.userId, entry?.full_name ?? 'Unknown user', NEW_VERSION, body.scopes);
        current = [
          ...current.filter((candidate) => candidate.userId !== body.userId),
          ...(body.scopes.length > 0 ? [saved] : []),
        ];
        // The real shape: what the transaction committed, plus the person for display.
        await route.fulfill({
          status: 200,
          json: {
            data: {
              receipt: { userId: body.userId, version: NEW_VERSION, grants: saved.grants },
              person: saved,
            },
          },
        });
        return;
      }
      await route.fallback();
    }
  );

  return {
    puts,
    directoryUrls,
    gets: () => getCount,
    setPeople: (people) => {
      current = people;
    },
    holdGets: () => {
      let release: () => void = () => undefined;
      gate = new Promise<void>((resolve) => {
        release = () => {
          gate = null;
          resolve();
        };
      });
      return release;
    },
  };
}

async function openManager(page: Page, adapter: AdapterConfig) {
  // The page is server-rendered, so the button shows before React hydrates and an early click is
  // dropped. The page's own data fetch runs only after hydration: wait for it, click once.
  const hydrated = page.waitForResponse((response) =>
    response.url().includes(adapter.hydrationUrl)
  );
  await page.goto(adapter.path, { waitUntil: 'domcontentloaded' });
  await hydrated;
  await page.getByRole('button', { name: adapter.button, exact: true }).first().click();
  await expect(page.getByRole('dialog', { name: adapter.title })).toBeVisible();
}

function rowOf(page: Page, name: string): Locator {
  return page.getByRole('listitem').filter({ hasText: name });
}

function scopeMenuOf(row: Locator, adapter: AdapterConfig): Locator {
  return row.getByRole('button', { name: new RegExp(`^${adapter.noun.plural} for `) });
}

function saveButton(row: Locator): Locator {
  return row.getByRole('button', { name: 'Save', exact: true });
}

async function tick(page: Page, label: string) {
  await page.getByRole('menuitemcheckbox', { name: label, exact: true }).click();
}

/** Picks Jordan Blake through "Add person", ticks the given scopes, and returns the draft row. */
async function pickJordan(page: Page, adapter: AdapterConfig, scopeLabels: string[]) {
  await page
    .getByRole('dialog', { name: adapter.title })
    .getByRole('button', { name: 'Choose' })
    .click();
  await page.getByRole('button', { name: /Jordan Blake/ }).click();
  const row = rowOf(page, 'Jordan Blake');
  // A new person starts with nothing ticked and cannot be saved empty.
  await expect(row.getByText(`Pick at least one ${adapter.noun.singular}`)).toBeVisible();
  await expect(saveButton(row)).toBeDisabled();
  await scopeMenuOf(row, adapter).click();
  for (const label of scopeLabels) await tick(page, label);
  await page.keyboard.press('Escape');
  await expect(saveButton(row)).toBeEnabled();
  return row;
}

const DIRECTORY = [[directoryEntry(JORDAN, 'Jordan Blake', 'Digital Marketing')]];

for (const adapter of ADAPTERS) {
  const labels = adapter.scopes.map((scope) => scope.label);
  const ids = adapter.scopes.map((scope) => scope.id);

  test.describe(`${adapter.key} access manager (ui-mocked)`, () => {
    test.beforeEach(async ({ loginAs }) => {
      await loginAs('super_admin');
    });

    test('lists each holder with the scopes they hold', async ({ page }) => {
      await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      const manager = page.getByRole('dialog', { name: adapter.title });

      await expect(manager.getByText('People with access')).toBeVisible();
      const alex = rowOf(page, 'Alex Rivera');
      await expect(alex).toHaveCount(1);
      await expect(alex).toContainText('alex.rivera@example.com');
      await expect(alex).toContainText('Employee');
      // Two scopes are named; one scope is named; nothing is dirty so no Save button.
      await expect(scopeMenuOf(alex, adapter)).toHaveText(
        new RegExp(`${labels[0]}, ${labels[1]}$`)
      );
      await expect(alex.getByRole('button', { name: 'Actions for Alex Rivera' })).toBeVisible();
      await expect(saveButton(alex)).toHaveCount(0);
      const casey = rowOf(page, 'Casey Morgan');
      await expect(scopeMenuOf(casey, adapter)).toHaveText(new RegExp(`${labels[2]}$`));

      // The menu offers every scope, ticked as held.
      await scopeMenuOf(alex, adapter).click();
      await expect(page.getByRole('menuitemcheckbox', { name: labels[0] ?? '' })).toBeChecked();
      await expect(page.getByRole('menuitemcheckbox', { name: labels[1] ?? '' })).toBeChecked();
      await expect(
        page.getByRole('menuitemcheckbox', { name: labels[2] ?? '', exact: true })
      ).not.toBeChecked();
      await page.keyboard.press('Escape');
    });

    test('add person, save sends the PUT and the row stays pending until the refetch', async ({
      page,
    }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      await expect(rowOf(page, 'Alex Rivera')).toBeVisible();

      const row = await pickJordan(page, adapter, [labels[2] ?? '', labels[0] ?? '']);
      // Nothing is sent until the admin presses Save.
      expect(stub.puts).toHaveLength(0);

      // Hold the refetch the save triggers, so the pending state can be observed.
      const release = stub.holdGets();
      const getsBefore = stub.gets();
      await saveButton(row).click();
      await expect.poll(() => stub.puts.length).toBe(1);
      // The new person's base version is the empty token, and scopes follow the scope-list order.
      expect(stub.puts[0]).toEqual({
        userId: JORDAN,
        expectedVersion: EMPTY_VERSION,
        scopes: [ids[0], ids[2]],
      });

      // The server has the grant, but the row stays pending until the list has refetched.
      await expect.poll(() => stub.gets()).toBeGreaterThan(getsBefore);
      await expect(row).toHaveAttribute('aria-busy', 'true');
      await expect(saveButton(row)).toBeDisabled();
      await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toHaveCount(0);

      release();
      await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toBeVisible();
      // Now Jordan is a listed person: a normal row with an actions menu and no Save button.
      const listed = rowOf(page, 'Jordan Blake');
      await expect(listed.getByRole('button', { name: 'Actions for Jordan Blake' })).toBeVisible();
      await expect(scopeMenuOf(listed, adapter)).toHaveText(
        new RegExp(`${labels[0]}, ${labels[2]}$`)
      );
      await expect(saveButton(listed)).toHaveCount(0);
      await expect(listed).not.toHaveAttribute('aria-busy', 'true');
    });

    // Not tagged for CI smoke: this spec needs real auth (realAuthSpecs) and the smoke step uses mock auth.
    // CI covers the UHP save round trip in e2e/integration/access-manager-uhp.spec.ts.
    test('grants a person access and then removes it', async ({ page }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      const row = await pickJordan(page, adapter, [labels[0] ?? '']);
      await saveButton(row).click();
      await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toBeVisible();
      expect(stub.puts).toEqual([
        { userId: JORDAN, expectedVersion: EMPTY_VERSION, scopes: [ids[0]] },
      ]);

      const listed = rowOf(page, 'Jordan Blake');
      await listed.getByRole('button', { name: 'Actions for Jordan Blake' }).click();
      await page.getByRole('menuitem', { name: 'Remove all access' }).click();
      await page
        .getByRole('dialog', { name: 'Remove access?' })
        .getByRole('button', { name: 'Remove access' })
        .click();
      await expect(page.getByText(`${adapter.subject} removed`, { exact: true })).toBeVisible();
      expect(stub.puts[1]).toEqual({ userId: JORDAN, expectedVersion: NEW_VERSION, scopes: [] });
      await expect(rowOf(page, 'Jordan Blake')).toHaveCount(0);
    });

    test('untick one scope on a holder, and Save sends the rest with their version', async ({
      page,
    }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      const alex = rowOf(page, 'Alex Rivera');

      await scopeMenuOf(alex, adapter).click();
      await tick(page, labels[0] ?? '');
      await page.keyboard.press('Escape');
      await saveButton(alex).click();

      await expect.poll(() => stub.puts.length).toBe(1);
      expect(stub.puts[0]).toEqual({
        userId: ALEX,
        expectedVersion: ALEX_VERSION,
        scopes: [ids[1]],
      });
      await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toBeVisible();
      await expect(scopeMenuOf(rowOf(page, 'Alex Rivera'), adapter)).toHaveText(
        new RegExp(`${labels[1]}$`)
      );
    });

    test('Remove all access asks first, then sends an empty set', async ({ page }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      const alex = rowOf(page, 'Alex Rivera');

      await alex.getByRole('button', { name: 'Actions for Alex Rivera' }).click();
      await page.getByRole('menuitem', { name: 'Remove all access' }).click();
      const confirm = page.getByRole('dialog', { name: 'Remove access?' });
      await expect(confirm).toContainText(`Alex Rivera will lose all ${adapter.inlineSubject}.`);
      // Cancelling sends nothing.
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expect(confirm).toHaveCount(0);
      expect(stub.puts).toHaveLength(0);
      await expect(alex).toBeVisible();

      await alex.getByRole('button', { name: 'Actions for Alex Rivera' }).click();
      await page.getByRole('menuitem', { name: 'Remove all access' }).click();
      await page
        .getByRole('dialog', { name: 'Remove access?' })
        .getByRole('button', { name: 'Remove access' })
        .click();
      await expect.poll(() => stub.puts.length).toBe(1);
      expect(stub.puts[0]).toEqual({ userId: ALEX, expectedVersion: ALEX_VERSION, scopes: [] });
      await expect(page.getByText(`${adapter.subject} removed`, { exact: true })).toBeVisible();
      // The refetched list no longer has Alex; Casey is still there.
      await expect(rowOf(page, 'Alex Rivera')).toHaveCount(0);
      await expect(rowOf(page, 'Casey Morgan')).toBeVisible();
    });

    test('a 409 refetches and shows the server state with the conflict notice', async ({
      page,
    }) => {
      const stub: { current?: Stub } = {};
      stub.current = await installStub(page, adapter, {
        directory: DIRECTORY,
        onPut: () => {
          // Another admin gave Jordan a scope first: the version moved.
          stub.current?.setPeople([
            person(ALEX, 'Alex Rivera', ALEX_VERSION, [ids[0] ?? '', ids[1] ?? '']),
            person(JORDAN, 'Jordan Blake', NEW_VERSION, [ids[1] ?? '']),
          ]);
          return {
            status: 409,
            json: {
              error: "Someone else changed this person's access. Review it and save again.",
              code: 'stale',
            },
          };
        },
      });
      await openManager(page, adapter);
      const manager = page.getByRole('dialog', { name: adapter.title });

      const row = await pickJordan(page, adapter, [labels[0] ?? '']);
      await saveButton(row).click();
      await expect.poll(() => stub.current?.puts.length).toBe(1);

      await expect(manager.locator('output')).toHaveText(
        "Someone else changed Jordan Blake's access. Review it and save again."
      );
      await expect(manager.getByRole('button', { name: 'Reload' })).toHaveCount(0);
      // The draft is gone and Jordan is listed as the server has him.
      const listed = rowOf(page, 'Jordan Blake');
      await expect(listed).toHaveCount(1);
      await expect(scopeMenuOf(listed, adapter)).toHaveText(new RegExp(`${labels[1]}$`));
      await expect(saveButton(listed)).toHaveCount(0);
      await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toHaveCount(0);
    });

    test.describe('refused saves', () => {
      test.use({
        allowedResponses: [[/^(403|422) PUT \/api\/(uhp|crm)\/access-grants$/], { scope: 'test' }],
      });

      test('a 403 is shown on the row and the draft stays so it can be retried', async ({
        page,
      }) => {
        const stub = await installStub(page, adapter, {
          directory: DIRECTORY,
          onPut: () => ({ status: 403, json: { error: 'Forbidden' } }),
        });
        await openManager(page, adapter);
        const row = await pickJordan(page, adapter, [labels[0] ?? '']);
        await saveButton(row).click();
        await expect.poll(() => stub.puts.length).toBe(1);

        await expect(
          page.getByText(`Failed to update ${adapter.inlineSubject}`, { exact: true })
        ).toBeVisible();
        await expect(row.getByRole('alert')).toHaveText('Forbidden');
        // Nothing was written: the draft row remains, enabled, and no success toast appeared.
        await expect(row).not.toHaveAttribute('aria-busy', 'true');
        await expect(saveButton(row)).toBeEnabled();
        await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toHaveCount(0);
      });

      test('a 422 (ineligible person) is shown on the row and nothing is saved', async ({
        page,
      }) => {
        const stub = await installStub(page, adapter, {
          directory: DIRECTORY,
          onPut: () => ({
            status: 422,
            json: { error: "This person can't be given access.", code: 'ineligible_user' },
          }),
        });
        await openManager(page, adapter);
        const row = await pickJordan(page, adapter, [labels[1] ?? '']);
        await saveButton(row).click();
        await expect.poll(() => stub.puts.length).toBe(1);

        await expect(row.getByRole('alert')).toHaveText("This person can't be given access.");
        await expect(
          page.getByText(`Failed to update ${adapter.inlineSubject}`, { exact: true })
        ).toBeVisible();
        await expect(saveButton(row)).toBeEnabled();
        await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toHaveCount(0);
      });
    });

    test('closing while a save is pending keeps the dialog open with a message', async ({
      page,
    }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      const manager = page.getByRole('dialog', { name: adapter.title });
      const row = await pickJordan(page, adapter, [labels[0] ?? '']);

      const release = stub.holdGets();
      await saveButton(row).click();
      await expect.poll(() => stub.puts.length).toBe(1);
      await expect(row).toHaveAttribute('aria-busy', 'true');

      // Escape is refused while the write is in flight, and the dialog says why.
      await page.keyboard.press('Escape');
      await expect(manager).toBeVisible();
      await expect(
        manager.getByText('Saving access. You can close this once it has finished.')
      ).toBeVisible();
      await expect(page.getByRole('dialog', { name: 'Discard unsaved changes?' })).toHaveCount(0);

      // Once the save has settled the message goes and the dialog closes normally.
      release();
      await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toBeVisible();
      await expect(
        manager.getByText('Saving access. You can close this once it has finished.')
      ).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(manager).toHaveCount(0);
    });

    test('closing with an unsaved draft asks to discard, and Discard sends nothing', async ({
      page,
    }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      await pickJordan(page, adapter, [labels[0] ?? '']);

      // Esc asks first; Cancel keeps the draft.
      await page.keyboard.press('Escape');
      const confirm = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
      await expect(confirm).toBeVisible();
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expect(confirm).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: adapter.title })).toBeVisible();
      await expect(saveButton(rowOf(page, 'Jordan Blake'))).toBeVisible();

      await page.keyboard.press('Escape');
      await page
        .getByRole('dialog', { name: 'Discard unsaved changes?' })
        .getByRole('button', { name: 'Discard' })
        .click();
      await expect(page.getByRole('dialog', { name: adapter.title })).toHaveCount(0);

      // Reopened: the draft is gone and nothing was sent.
      await page.getByRole('button', { name: adapter.button, exact: true }).first().click();
      await expect(rowOf(page, 'Alex Rivera')).toBeVisible();
      await expect(rowOf(page, 'Jordan Blake')).toHaveCount(0);
      expect(stub.puts).toHaveLength(0);
    });

    test('a clean manager closes without asking', async ({ page }) => {
      await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: adapter.title })).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: 'Discard unsaved changes?' })).toHaveCount(0);
    });

    test('works at 390px and has no serious accessibility violations', async ({
      page,
    }, testInfo) => {
      await installStub(page, adapter, { directory: DIRECTORY });
      await page.setViewportSize({ width: 390, height: 844 });
      await openManager(page, adapter);
      // A draft row shows its Cancel and Save buttons next to the scope menu in the narrow layout.
      const row = await pickJordan(page, adapter, [labels[0] ?? '', labels[1] ?? '']);
      await expect(row.getByRole('button', { name: 'Cancel' })).toBeVisible();

      const dialog = page.getByRole('dialog', { name: adapter.title });
      const box = await dialog.boundingBox();
      expect(box?.width ?? 0).toBeLessThanOrEqual(390);
      // No horizontal overflow inside the dialog.
      const overflow = await dialog.evaluate(
        (element) => element.scrollWidth - element.clientWidth
      );
      expect(overflow).toBeLessThanOrEqual(1);

      await expectNoA11yViolations(page, { include: '[role="dialog"]' });
      const shot = testInfo.outputPath(`access-manager-${adapter.key.toLowerCase()}-390.png`);
      await page.screenshot({ path: shot, fullPage: false });
      await testInfo.attach(`access-manager-${adapter.key.toLowerCase()}-390`, {
        path: shot,
        contentType: 'image/png',
      });
    });
  });
}

test.describe('CRM picker (ui-mocked)', () => {
  const adapter = ADAPTERS[1] as AdapterConfig;

  test.beforeEach(async ({ loginAs }) => {
    await loginAs('super_admin');
  });

  test('offers a Digital Marketing person from directory page 2 and not an Operations person', async ({
    page,
  }) => {
    const stub = await installStub(page, adapter, {
      // The server's rule is a case-insensitive substring match on "marketing", which the directory
      // API cannot filter on, so the picker reads every page. Jordan is only on page 2.
      directory: [
        [
          directoryEntry(RILEY, 'Riley Quinn', 'Operations'),
          directoryEntry(SAM, 'Sam Lee', 'GROWTH MARKETING'),
        ],
        [directoryEntry(JORDAN, 'Jordan Blake', 'Digital Marketing')],
      ],
    });
    await openManager(page, adapter);

    await page
      .getByRole('dialog', { name: adapter.title })
      .getByRole('button', { name: 'Choose' })
      .click();
    await expect(page.getByRole('button', { name: /Jordan Blake/ })).toBeVisible();
    // The match is case-insensitive.
    await expect(page.getByRole('button', { name: /Sam Lee/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Riley Quinn/ })).toHaveCount(0);
    expect(stub.directoryUrls.some((url) => new URL(url).searchParams.get('page') === '2')).toBe(
      true
    );

    // Picking the page-2 person adds a draft row that can be saved once a tracker is ticked.
    await page.getByRole('button', { name: /Jordan Blake/ }).click();
    const row = rowOf(page, 'Jordan Blake');
    await expect(row.getByText('Pick at least one tracker')).toBeVisible();
  });
});

test.describe('UHP picker (ui-mocked)', () => {
  const adapter = ADAPTERS[0] as AdapterConfig;

  test.beforeEach(async ({ loginAs }) => {
    await loginAs('super_admin');
  });

  test('searches employees and associates, excluding terminated and inactive people', async ({
    page,
  }) => {
    const stub = await installStub(page, adapter, { directory: DIRECTORY });
    await openManager(page, adapter);
    await page
      .getByRole('dialog', { name: adapter.title })
      .getByRole('button', { name: 'Choose' })
      .click();
    await expect(page.getByRole('button', { name: /Jordan Blake/ })).toBeVisible();

    const url = new URL(stub.directoryUrls[0] ?? 'http://invalid.test/');
    expect(url.searchParams.get('roles')).toBe('employee,associate');
    const statuses = (url.searchParams.get('status') ?? '').split(',');
    expect(statuses).toEqual(
      expect.arrayContaining(['active', 'on_leave', 'pending_onboarding', 'awaiting_approval'])
    );
    expect(statuses).not.toContain('terminated');
    expect(statuses).not.toContain('inactive');
  });
});
