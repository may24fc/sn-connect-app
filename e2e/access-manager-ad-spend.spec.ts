import type { Locator, Page } from '@playwright/test';
import { expect, expectNoA11yViolations, test } from './fixtures';

/**
 * ui-mocked: the person-first Ad Spend access manager (Grant Access dialog). The people view
 * (`GET /api/marketing/access-grants?view=people`), the directory and the save
 * (`PUT /api/marketing/access-grants`) are stubbed, so these specs prove the UI and the exact
 * request body it sends. The real save, RLS and the stale-version race are proven by
 * tests/rls/marketing-access-grants-set.rls.test.ts and
 * e2e/integration/access-manager-ad-spend.spec.ts.
 */

const PLATFORMS = [
  { id: '00000000-0000-4000-8000-000000000001', label: 'Meta Ads' },
  { id: '00000000-0000-4000-8000-000000000002', label: 'Google Ads' },
  { id: '00000000-0000-4000-8000-000000000003', label: 'Email Marketing' },
  { id: '00000000-0000-4000-8000-000000000004', label: 'SEO' },
  { id: '00000000-0000-4000-8000-000000000005', label: 'LinkedIn Ads' },
  { id: '00000000-0000-4000-8000-000000000006', label: 'TikTok Ads' },
];
const [META, GOOGLE, EMAIL, SEO, LINKEDIN, TIKTOK] = PLATFORMS.map((platform) => platform.id) as [
  string,
  string,
  string,
  string,
  string,
  string,
];

const ALEX = '10000000-0000-4000-8000-000000000001';
const SAM = '10000000-0000-4000-8000-000000000002';
const MORGAN = '10000000-0000-4000-8000-000000000003';
const JORDAN = '10000000-0000-4000-8000-000000000004';
const ALEX_VERSION = 'a1'.repeat(16);
const ALEX_NEW_VERSION = 'b2'.repeat(16);
const SAM_VERSION = 'c3'.repeat(16);
const MORGAN_VERSION = 'd4'.repeat(16);
const STALE_NOTICE = "Someone else changed Alex Rivera's access. Review it and save again.";

interface StubGrant {
  scopeId: string;
  canSubmit: boolean;
  canViewOverview: boolean;
}
interface StubPerson {
  userId: string;
  fullName: string;
  email: string;
  avatarUrl: null;
  role: string;
  position: string;
  departmentName: string;
  version: string;
  grants: StubGrant[];
}

function person(
  userId: string,
  fullName: string,
  version: string,
  grants: StubGrant[]
): StubPerson {
  return {
    userId,
    fullName,
    email: `${fullName.toLowerCase().replace(' ', '.')}@example.com`,
    avatarUrl: null,
    role: 'employee',
    position: 'Paid Media',
    departmentName: 'Marketing',
    version,
    grants,
  };
}

/** Alex holds a mixed-flags pair: Add entries on Meta only, See overview on TikTok only. */
const alex = () =>
  person(ALEX, 'Alex Rivera', ALEX_VERSION, [
    { scopeId: META, canSubmit: true, canViewOverview: false },
    { scopeId: TIKTOK, canSubmit: false, canViewOverview: true },
  ]);
const sam = () =>
  person(SAM, 'Sam Lee', SAM_VERSION, [{ scopeId: META, canSubmit: true, canViewOverview: true }]);
/** Morgan holds a legacy both-off row on Google Ads next to a normal Meta grant. */
const morgan = () =>
  person(MORGAN, 'Morgan Ellis', MORGAN_VERSION, [
    { scopeId: META, canSubmit: true, canViewOverview: true },
    { scopeId: GOOGLE, canSubmit: false, canViewOverview: false },
  ]);

const JORDAN_ENTRY = {
  user_id: JORDAN,
  employee_id: null,
  avatar_url: null,
  full_name: 'Jordan Blake',
  first_name: 'Jordan',
  last_name: 'Blake',
  role: 'employee',
  position: 'Designer',
  status: 'active',
  email: 'jordan.blake@example.com',
};

interface PutBody {
  userId: string;
  expectedVersion: string;
  grants: Array<{ platformId: string; canSubmit: boolean; canViewOverview: boolean }>;
}

interface Stub {
  puts: PutBody[];
  /** Every GET ?view=people since the stub was installed. */
  gets: () => number;
  /** Replaces what the next GET serves (another admin's change). */
  setPeople: (people: StubPerson[]) => void;
  /** While true, GET ?view=people answers 400. */
  failGets: (failing: boolean) => void;
  /** Holds the next PUT's response until the returned function is called. */
  holdNextPut: () => () => void;
}

/** `callNumber` is 1 for the first PUT. */
type PutHandler = (body: PutBody, callNumber: number) => { status: number; json: unknown } | 'ok';

function adSpendResponse(year: number) {
  return {
    data: {
      platforms: PLATFORMS.map((platform) => ({
        id: platform.id,
        name: platform.label,
        code: platform.label.toLowerCase().split(' ')[0],
        canSubmit: true,
        canImport: true,
      })),
      entries: [],
      overview: {
        totalByPlatform: [{ platform: 'Total', total: '$0.00', isTotal: true }],
        monthly: [],
      },
      period: { value: String(year), label: String(year), year, isAllTime: false },
    },
  };
}

async function installStub(
  page: Page,
  options: {
    people?: () => StubPerson[];
    onPut?: PutHandler;
  } = {}
): Promise<Stub> {
  let current = options.people ? options.people() : [alex(), sam(), morgan()];
  const puts: PutBody[] = [];
  let getCount = 0;
  let gettingFails = false;
  let gate: Promise<void> | null = null;
  const year = new Date().getFullYear();

  await page.route(/\/api\/marketing\/ad-spend\?period=.*$/, (route) =>
    route.fulfill({ status: 200, json: adSpendResponse(year) })
  );
  await page.route(/\/api\/directory\?/, (route) =>
    route.fulfill({
      status: 200,
      json: { data: [JORDAN_ENTRY], pagination: { total: 1, page: 1, pageSize: 20 } },
    })
  );
  await page.route(/\/api\/marketing\/access-grants(\?.*)?$/, async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      getCount += 1;
      if (gettingFails) {
        await route.fulfill({ status: 400, json: { error: 'Failed to load ad spend access' } });
        return;
      }
      await route.fulfill({
        status: 200,
        json: { data: { scopes: PLATFORMS, people: current } },
      });
      return;
    }
    if (request.method() === 'PUT') {
      const body = request.postDataJSON() as PutBody;
      puts.push(body);
      if (gate) {
        await gate;
        gate = null;
      }
      const outcome = options.onPut ? options.onPut(body, puts.length) : 'ok';
      if (outcome === 'ok') {
        // The server-confirmed save: the next GET shows the saved state with a new version.
        current = current.map((entry) =>
          entry.userId === body.userId
            ? {
                ...entry,
                version: 'e5'.repeat(16),
                grants: body.grants.map((grant) => ({ scopeId: grant.platformId, ...grant })),
              }
            : entry
        );
        const saved = current.find((entry) => entry.userId === body.userId);
        // The real shape: what the transaction committed, plus the person for display.
        await route.fulfill({
          status: 200,
          json: {
            data: {
              receipt: { userId: body.userId, version: saved?.version, grants: saved?.grants },
              person: saved ?? null,
            },
          },
        });
        return;
      }
      await route.fulfill({ status: outcome.status, json: outcome.json });
      return;
    }
    await route.fallback();
  });

  return {
    puts,
    gets: () => getCount,
    setPeople: (people) => {
      current = people;
    },
    failGets: (failing) => {
      gettingFails = failing;
    },
    holdNextPut: () => {
      let release: () => void = () => undefined;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

async function openManager(page: Page) {
  // The page is server-rendered, so the button shows before React hydrates and an early click is
  // dropped. The dashboard's own data fetch runs only after hydration: wait for it, click once.
  const hydrated = page.waitForResponse((response) =>
    response.url().includes('/api/marketing/ad-spend?period=')
  );
  await page.goto('/admin/marketing/ad-spend', { waitUntil: 'domcontentloaded' });
  await hydrated;
  await page.getByRole('button', { name: 'Grant Access' }).click();
  await expect(page.getByRole('dialog', { name: 'Manage ad spend access' })).toBeVisible();
}

function rowOf(page: Page, name: string): Locator {
  return page
    .getByRole('listitem')
    .filter({ has: page.getByRole('button', { name: `Actions for ${name}` }) });
}

async function openPlatformMenu(row: Locator) {
  await row.getByRole('button', { name: /^platforms for / }).click();
}

function menuItem(page: Page, name: string) {
  return page.getByRole('menuitemcheckbox', { name, exact: true });
}

function saveButton(row: Locator) {
  return row.getByRole('button', { name: 'Save', exact: true });
}

const on = (platformId: string, canSubmit = true, canViewOverview = true) => ({
  platformId,
  canSubmit,
  canViewOverview,
});

test.describe('Ad Spend access manager (ui-mocked)', { tag: '@smoke' }, () => {
  test.beforeEach(async ({ loginAs }) => {
    await loginAs('super_admin');
  });

  test('Select all, then untick one, saves the other five with their flags', async ({ page }) => {
    const stub = await installStub(page);
    await openManager(page);
    const row = rowOf(page, 'Sam Lee');

    await openPlatformMenu(row);
    await menuItem(page, 'Select all').click();
    await menuItem(page, 'TikTok Ads').click();
    await page.keyboard.press('Escape');
    await expect(row.getByRole('button', { name: /^platforms for / })).toContainText(
      '5 of 6 platforms'
    );

    await saveButton(row).click();
    await expect.poll(() => stub.puts.length).toBe(1);
    expect(stub.puts[0]).toEqual({
      userId: SAM,
      expectedVersion: SAM_VERSION,
      // Scope-list order; Sam's loaded Meta flags are kept, new platforms start with both on.
      grants: [on(META), on(GOOGLE), on(EMAIL), on(SEO), on(LINKEDIN)],
    });
    await expect(page.getByText('Ad spend access saved')).toBeVisible();
  });

  test('a mixed-flags row renders as loaded and a save carries its loaded values unchanged', async ({
    page,
  }) => {
    const stub = await installStub(page);
    await openManager(page);
    const row = rowOf(page, 'Alex Rivera');

    await expect(row.getByRole('checkbox', { name: 'Meta Ads: Add entries' })).toBeChecked();
    await expect(row.getByRole('checkbox', { name: 'Meta Ads: See overview' })).not.toBeChecked();
    await expect(row.getByRole('checkbox', { name: 'TikTok Ads: Add entries' })).not.toBeChecked();
    await expect(row.getByRole('checkbox', { name: 'TikTok Ads: See overview' })).toBeChecked();
    // Nothing edited: there is nothing to save.
    await expect(saveButton(row)).toHaveCount(0);

    // Untick then re-tick a loaded platform: its LOADED flags return, not both on, and the row
    // is clean again.
    await openPlatformMenu(row);
    await menuItem(page, 'Meta Ads').click();
    await expect(row.getByRole('checkbox', { name: 'Meta Ads: Add entries' })).toHaveCount(0);
    await menuItem(page, 'Meta Ads').click();
    await page.keyboard.press('Escape');
    await expect(row.getByRole('checkbox', { name: 'Meta Ads: Add entries' })).toBeChecked();
    await expect(row.getByRole('checkbox', { name: 'Meta Ads: See overview' })).not.toBeChecked();
    await expect(saveButton(row)).toHaveCount(0);

    // Add one platform: the save sends the two loaded rows exactly as loaded, plus the new one.
    await openPlatformMenu(row);
    await menuItem(page, 'Google Ads').click();
    await page.keyboard.press('Escape');
    await saveButton(row).click();
    await expect.poll(() => stub.puts.length).toBe(1);
    expect(stub.puts[0]).toEqual({
      userId: ALEX,
      expectedVersion: ALEX_VERSION,
      grants: [on(META, true, false), on(GOOGLE), on(TIKTOK, false, true)],
    });
  });

  test('a legacy both-off platform is marked and saves back unchanged', async ({ page }) => {
    const stub = await installStub(page);
    await openManager(page);
    const row = rowOf(page, 'Morgan Ellis');

    await expect(row.getByText('No permissions')).toBeVisible();
    await expect(row.getByRole('checkbox', { name: 'Google Ads: Add entries' })).not.toBeChecked();
    await expect(row.getByRole('checkbox', { name: 'Google Ads: See overview' })).not.toBeChecked();

    // Editing a different platform is allowed: the legacy row is an untouched no-op.
    await row.getByRole('checkbox', { name: 'Meta Ads: See overview' }).uncheck();
    await expect(saveButton(row)).toBeEnabled();
    await saveButton(row).click();
    await expect.poll(() => stub.puts.length).toBe(1);
    expect(stub.puts[0]).toEqual({
      userId: MORGAN,
      expectedVersion: MORGAN_VERSION,
      grants: [on(META, true, false), on(GOOGLE, false, false)],
    });
  });

  test('a conflict (409) shows a dialog-level notice, and the next save uses the new version', async ({
    page,
  }) => {
    const stub: { current?: Stub } = {};
    stub.current = await installStub(page, {
      onPut: (_body, callNumber) => {
        if (callNumber > 1) return 'ok';
        // Another admin removed TikTok Ads first: the server's version has moved on.
        const changed = alex();
        changed.version = ALEX_NEW_VERSION;
        changed.grants = [{ scopeId: META, canSubmit: true, canViewOverview: false }];
        stub.current?.setPeople([changed, sam(), morgan()]);
        return { status: 409, json: { error: 'Someone else changed this access.', code: 'stale' } };
      },
    });
    const { puts } = stub.current;
    await openManager(page);
    const manager = page.getByRole('dialog', { name: 'Manage ad spend access' });
    const row = rowOf(page, 'Alex Rivera');

    await openPlatformMenu(row);
    await menuItem(page, 'Google Ads').click();
    await page.keyboard.press('Escape');
    await saveButton(row).click();

    // The notice is an output element of the dialog itself, above "Add person", not in the row.
    const notice = manager.locator('output').filter({ hasText: STALE_NOTICE });
    await expect(notice).toHaveText(STALE_NOTICE);
    await expect(row.locator('output')).toHaveCount(0);
    const noticeBox = await notice.boundingBox();
    const addPersonBox = await manager.getByText('Add person', { exact: true }).boundingBox();
    expect(noticeBox?.y ?? 0).toBeLessThan(addPersonBox?.y ?? 0);
    await expect(manager.getByRole('button', { name: 'Reload' })).toHaveCount(0);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.expectedVersion).toBe(ALEX_VERSION);

    // The row shows the server's state, not the discarded edit, and is clean.
    await expect(row.getByRole('button', { name: /^platforms for / })).toContainText('Meta Ads');
    await expect(row.getByRole('checkbox', { name: 'TikTok Ads: See overview' })).toHaveCount(0);
    await expect(saveButton(row)).toHaveCount(0);

    // Reviewing and saving again sends the NEW version, and succeeds.
    await openPlatformMenu(row);
    await menuItem(page, 'SEO').click();
    await page.keyboard.press('Escape');
    await saveButton(row).click();
    await expect.poll(() => puts.length).toBe(2);
    expect(puts[1]).toEqual({
      userId: ALEX,
      expectedVersion: ALEX_NEW_VERSION,
      grants: [on(META, true, false), on(SEO)],
    });
    await expect(page.getByText('Ad spend access saved')).toBeVisible();
    await expect(manager.locator('output')).toHaveCount(0);
  });

  test('when the refresh after a conflict fails, the notice offers Reload, which recovers', async ({
    page,
  }) => {
    const stub: { current?: Stub } = {};
    stub.current = await installStub(page, {
      onPut: () => {
        const changed = alex();
        changed.version = ALEX_NEW_VERSION;
        changed.grants = [{ scopeId: META, canSubmit: true, canViewOverview: false }];
        stub.current?.setPeople([changed, sam(), morgan()]);
        // The refresh the app runs after the 409 will fail.
        stub.current?.failGets(true);
        return { status: 409, json: { error: 'Someone else changed this access.', code: 'stale' } };
      },
    });
    const { puts } = stub.current;
    await openManager(page);
    const manager = page.getByRole('dialog', { name: 'Manage ad spend access' });
    const row = rowOf(page, 'Alex Rivera');

    await openPlatformMenu(row);
    await menuItem(page, 'Google Ads').click();
    await page.keyboard.press('Escape');
    await saveButton(row).click();

    await expect(manager.locator('output')).toContainText('could not be loaded');
    await expect(manager.locator('output')).toContainText("Alex Rivera's access");
    const reload = manager.getByRole('button', { name: 'Reload' });
    await expect(reload).toBeVisible();
    expect(puts).toHaveLength(1);

    // The server is reachable again: Reload fetches fresh data and the notice becomes the normal one.
    const getsBefore = stub.current.gets();
    stub.current.failGets(false);
    await reload.click();
    await expect(manager.locator('output')).toHaveText(STALE_NOTICE);
    await expect(manager.getByRole('button', { name: 'Reload' })).toHaveCount(0);
    expect(stub.current.gets()).toBeGreaterThan(getsBefore);
    await expect(
      rowOf(page, 'Alex Rivera').getByRole('button', { name: /^platforms for / })
    ).toContainText('Meta Ads');
    await expect(manager.getByRole('alert')).toHaveCount(0);
  });

  test('any other save error keeps the row dirty with an alert', async ({ page }) => {
    const stub = await installStub(page, {
      onPut: () => ({
        status: 400,
        json: { error: 'One of the platforms is no longer available.', code: 'unknown_scope' },
      }),
    });
    await openManager(page);
    const row = rowOf(page, 'Alex Rivera');

    await openPlatformMenu(row);
    await menuItem(page, 'Google Ads').click();
    await page.keyboard.press('Escape');
    await saveButton(row).click();

    await expect(row.getByRole('alert')).toHaveText('One of the platforms is no longer available.');
    // Still dirty and retryable: the edit and the Save button are still there, no stale notice.
    await expect(saveButton(row)).toBeEnabled();
    await expect(row.getByRole('button', { name: /^platforms for / })).toContainText(
      '3 of 6 platforms'
    );
    await expect(row.locator('output')).toHaveCount(0);
    expect(stub.puts).toHaveLength(1);
  });

  test('Save is disabled with its reason until the row can be saved', async ({ page }) => {
    const stub = await installStub(page);
    await openManager(page);

    // An edited platform with every permission off.
    const alexRow = rowOf(page, 'Alex Rivera');
    await alexRow.getByRole('checkbox', { name: 'Meta Ads: Add entries' }).uncheck();
    await expect(saveButton(alexRow)).toBeDisabled();
    await expect(
      alexRow.getByText('Turn on at least one permission for Meta Ads, or untick it')
    ).toBeVisible();
    // The reason is wired to the button for assistive technology.
    const describedBy = await saveButton(alexRow).getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    await expect(page.locator(`[id="${describedBy}"]`)).toHaveText(
      'Turn on at least one permission for Meta Ads, or untick it'
    );
    await alexRow.getByRole('checkbox', { name: 'Meta Ads: See overview' }).check();
    await expect(saveButton(alexRow)).toBeEnabled();

    // A new person with no platform picked.
    await page
      .getByRole('dialog', { name: 'Manage ad spend access' })
      .getByRole('button', { name: 'Choose' })
      .click();
    // Pick with the keyboard: the new row's platform menu trigger then takes focus.
    await page.getByRole('button', { name: /Jordan Blake/ }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: /^platforms for Jordan Blake/ })).toBeFocused();
    // A not-yet-saved person has no row-actions menu, so find the row by name.
    const jordanRow = page.getByRole('listitem').filter({ hasText: 'Jordan Blake' }).first();
    await expect(saveButton(jordanRow)).toBeDisabled();
    await expect(jordanRow.getByText('Pick at least one platform')).toBeVisible();

    await openPlatformMenu(jordanRow);
    await menuItem(page, 'Meta Ads').click();
    await page.keyboard.press('Escape');
    await expect(saveButton(jordanRow)).toBeEnabled();
    expect(stub.puts).toHaveLength(0);

    await saveButton(jordanRow).click();
    await expect.poll(() => stub.puts.length).toBe(1);
    // A new person starts from the empty-set version.
    expect(stub.puts[0]).toEqual({
      userId: JORDAN,
      expectedVersion: 'd41d8cd98f00b204e9800998ecf8427e',
      grants: [on(META)],
    });
  });

  test('closing with unsaved changes asks to discard, and Discard drops them', async ({ page }) => {
    const stub = await installStub(page);
    await openManager(page);
    const row = rowOf(page, 'Alex Rivera');

    await openPlatformMenu(row);
    await menuItem(page, 'Google Ads').click();
    await page.keyboard.press('Escape');
    await expect(saveButton(row)).toBeVisible();

    // Esc on the manager asks first; keeping editing leaves the draft intact.
    await page.keyboard.press('Escape');
    const confirm = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'Manage ad spend access' })).toBeVisible();
    await expect(saveButton(row)).toBeVisible();

    await page.keyboard.press('Escape');
    await page
      .getByRole('dialog', { name: 'Discard unsaved changes?' })
      .getByRole('button', { name: 'Discard' })
      .click();
    await expect(page.getByRole('dialog', { name: 'Manage ad spend access' })).toHaveCount(0);

    // Reopened: the edit is gone and nothing was sent.
    await page.getByRole('button', { name: 'Grant Access' }).click();
    await expect(saveButton(rowOf(page, 'Alex Rivera'))).toHaveCount(0);
    expect(stub.puts).toHaveLength(0);
  });

  test('a clean manager closes without asking', async ({ page }) => {
    await installStub(page);
    await openManager(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Manage ad spend access' })).toHaveCount(0);
  });

  test('Remove all access confirms first, then sends an empty set', async ({ page }) => {
    const stub = await installStub(page);
    await openManager(page);
    const row = rowOf(page, 'Sam Lee');

    await row.getByRole('button', { name: 'Actions for Sam Lee' }).click();
    await page.getByRole('menuitem', { name: 'Remove all access' }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove access?' });
    await expect(confirm).toContainText('Sam Lee will lose all ad spend access.');
    // Cancelling sends nothing.
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    expect(stub.puts).toHaveLength(0);

    await row.getByRole('button', { name: 'Actions for Sam Lee' }).click();
    await page.getByRole('menuitem', { name: 'Remove all access' }).click();
    await page
      .getByRole('dialog', { name: 'Remove access?' })
      .getByRole('button', { name: 'Remove access' })
      .click();
    await expect.poll(() => stub.puts.length).toBe(1);
    expect(stub.puts[0]).toEqual({ userId: SAM, expectedVersion: SAM_VERSION, grants: [] });
    await expect(page.getByText('Ad spend access removed')).toBeVisible();
  });

  test('the remove prompt sends the version from when it opened, even if the list refreshes', async ({
    page,
  }) => {
    const stub = await installStub(page);
    await openManager(page);
    const row = rowOf(page, 'Sam Lee');

    // Start a save for a different person and hold its response.
    const release = stub.holdNextPut();
    const alexRow = rowOf(page, 'Alex Rivera');
    await openPlatformMenu(alexRow);
    await menuItem(page, 'Google Ads').click();
    await page.keyboard.press('Escape');
    await saveButton(alexRow).click();
    await expect.poll(() => stub.puts.length).toBe(1);

    await row.getByRole('button', { name: 'Actions for Sam Lee' }).click();
    await page.getByRole('menuitem', { name: 'Remove all access' }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove access?' });
    await expect(confirm).toBeVisible();

    // While the prompt is open the list refreshes: another admin changed Sam, and a save of a
    // different row (held until now) settles and refetches the people view.
    const newSam = sam();
    newSam.version = 'f6'.repeat(16);
    newSam.grants = [
      { scopeId: META, canSubmit: true, canViewOverview: true },
      { scopeId: SEO, canSubmit: true, canViewOverview: true },
    ];
    stub.setPeople([alex(), newSam, morgan()]);
    const getsBefore = stub.gets();
    release();
    await expect.poll(() => stub.gets()).toBeGreaterThan(getsBefore);
    // The refetched list now shows Sam's new platforms behind the prompt.
    await expect(confirm).toBeVisible();

    await confirm.getByRole('button', { name: 'Remove access' }).click();
    await expect.poll(() => stub.puts.length).toBe(2);
    // The version Sam had when the admin saw the prompt, not the refreshed one.
    expect(stub.puts[1]).toEqual({ userId: SAM, expectedVersion: SAM_VERSION, grants: [] });
  });

  test('unticking every platform and pressing Save is a confirmed removal', async ({ page }) => {
    const stub = await installStub(page);
    await openManager(page);
    const row = rowOf(page, 'Alex Rivera');

    await openPlatformMenu(row);
    await menuItem(page, 'Select all').click(); // ticks the rest
    await menuItem(page, 'Select all').click(); // clears everything
    await page.keyboard.press('Escape');
    await expect(row.getByRole('button', { name: /^platforms for / })).toContainText(
      'No platforms'
    );
    // An existing person may be saved empty: it is a removal, not a block.
    await expect(saveButton(row)).toBeEnabled();
    await saveButton(row).click();
    await expect(stub.puts).toHaveLength(0);
    const confirm = page.getByRole('dialog', { name: 'Remove access?' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Remove access' }).click();
    await expect.poll(() => stub.puts.length).toBe(1);
    expect(stub.puts[0]).toEqual({ userId: ALEX, expectedVersion: ALEX_VERSION, grants: [] });
  });

  test('works at 390px and has no serious accessibility violations', async ({ page }, testInfo) => {
    await installStub(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await openManager(page);
    const row = rowOf(page, 'Alex Rivera');

    // A dirty row shows its flags, Save, and Cancel in the narrow layout.
    await openPlatformMenu(row);
    await menuItem(page, 'Google Ads').click();
    await page.keyboard.press('Escape');
    await expect(saveButton(row)).toBeVisible();

    const dialog = page.getByRole('dialog', { name: 'Manage ad spend access' });
    const box = await dialog.boundingBox();
    expect(box?.width ?? 0).toBeLessThanOrEqual(390);
    // No horizontal overflow inside the dialog.
    const overflow = await dialog.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    await expectNoA11yViolations(page, { include: '[role="dialog"]' });
    await page.screenshot({
      path: testInfo.outputPath('access-manager-390.png'),
      fullPage: false,
    });
    await testInfo.attach('access-manager-390', {
      path: testInfo.outputPath('access-manager-390.png'),
      contentType: 'image/png',
    });
  });
});
