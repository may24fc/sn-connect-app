import type { Locator, Page } from '@playwright/test';
import { expect, expectNoA11yViolations, test } from './fixtures';

/**
 * ui-mocked: the single-scope access managers (ATS, Revenue Forecast, AI Spending) on the shared
 * `AccessManagerDialog`. Each feature's grants list (GET), grant (POST), revoke (DELETE) and the
 * admin directory are stubbed, so these specs prove the UI and the exact request it sends. The
 * server rules (who may grant, who is eligible) are proven by the route and RLS tests.
 */

const ALEX = '10000000-0000-4000-8000-000000000001';
const JORDAN = '10000000-0000-4000-8000-000000000002';
const CASEY = '10000000-0000-4000-8000-000000000003';

interface AdapterConfig {
  key: string;
  /** The page that renders the feature's manager button. */
  path: string;
  button: string;
  title: string;
  /** Toast subject, e.g. "ATS access". */
  subject: string;
  /** The subject mid-sentence, as the dialog writes it. */
  inlineSubject: string;
  grantsPath: string;
  /** A request the page itself makes after hydration; waiting for it makes the first click land. */
  hydrationUrl: string;
  /** What the row shows under the name besides email and role. */
  rowMeta: string;
}

const ADAPTERS: AdapterConfig[] = [
  {
    key: 'ATS',
    path: '/admin/recruitment',
    button: 'ATS access',
    title: 'Manage ATS access',
    subject: 'ATS access',
    inlineSubject: 'ATS access',
    grantsPath: '/api/ats/access-grants',
    hydrationUrl: '/api/jobs?',
    rowMeta: 'Recruiter',
  },
  {
    key: 'Revenue Forecast',
    path: '/super-admin/revenue-forecast',
    button: 'Grant Access',
    title: 'Manage Revenue Forecast access',
    subject: 'Revenue Forecast access',
    inlineSubject: 'Revenue Forecast access',
    grantsPath: '/api/revenue-forecast/access-grants',
    hydrationUrl: '/api/revenue-forecast/entries',
    // Revenue Forecast is department-scoped: the row shows the department in place of the position.
    rowMeta: 'Marketing',
  },
  {
    key: 'AI Spending',
    path: '/ai-spending',
    button: 'Grant access',
    title: 'Manage AI Spending access',
    subject: 'AI Spending access',
    inlineSubject: 'AI Spending access',
    grantsPath: '/api/ai-expenses/access-grants',
    hydrationUrl: '/api/ai-expenses/categories',
    rowMeta: 'Recruiter',
  },
];

interface StubGrantRecord {
  id: string;
  userId: string;
  accessLevel: string;
  grantedAt: string;
  grantedBy: string | null;
  grantedByName: string | null;
  fullName: string;
  email: string;
  role: string;
  department: string;
  position: string;
  avatarUrl: null;
}

function grantRecord(userId: string, fullName: string): StubGrantRecord {
  return {
    id: `grant-${userId}`,
    userId,
    accessLevel: 'full',
    grantedAt: '2026-12-01T00:00:00.000Z',
    grantedBy: null,
    grantedByName: null,
    fullName,
    email: `${fullName.toLowerCase().replace(' ', '.')}@example.com`,
    role: 'employee',
    department: 'Marketing',
    position: 'Recruiter',
    avatarUrl: null,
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

interface UserBody {
  userId: string;
}

/** `'ok'` applies the change to the stubbed server; anything else is sent as the response. */
type WriteHandler = (body: UserBody) => { status: number; json: unknown } | 'ok';

interface Stub {
  posts: UserBody[];
  deletes: UserBody[];
  /** Every directory page number the picker asked for. */
  directoryPages: number[];
  gets: () => number;
  /** Changes what the next GET serves (another admin's change). */
  setGrants: (grants: StubGrantRecord[]) => void;
  /** Holds every grants GET until the returned function is called. */
  holdGets: () => () => void;
}

async function installStub(
  page: Page,
  adapter: AdapterConfig,
  options: {
    /** The directory, one array per page. */
    directory: Array<Array<ReturnType<typeof directoryEntry>>>;
    onPost?: WriteHandler;
    onDelete?: WriteHandler;
  }
): Promise<Stub> {
  let current: StubGrantRecord[] = [grantRecord(ALEX, 'Alex Rivera')];
  const posts: UserBody[] = [];
  const deletes: UserBody[] = [];
  const directoryPages: number[] = [];
  let getCount = 0;
  let gate: Promise<void> | null = null;
  const empty = { data: [], pagination: { total: 0, page: 1, pageSize: 100, totalPages: 1 } };

  // The host page's own data, empty: only the manager button on it matters here.
  await page.route(/\/api\/jobs\?/, (route) => route.fulfill({ status: 200, json: empty }));
  await page.route(/\/api\/applications\?/, (route) => route.fulfill({ status: 200, json: empty }));
  await page.route(/\/api\/revenue-forecast\/(entries|goals)(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { data: [] } })
  );
  await page.route(/\/api\/ai-expenses\/categories(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { providers: [] } })
  );
  await page.route(/\/api\/ai-expenses(\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { data: [] } })
  );
  await page.route(/\/api\/(ats|revenue-forecast|ai-expenses)\/access(\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      json: { data: { canAccess: true, hasGrant: false, role: 'super_admin' } },
    })
  );

  await page.route(/\/api\/directory\?/, (route) => {
    const requested = Number(new URL(route.request().url()).searchParams.get('page') ?? '1');
    directoryPages.push(requested);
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
    new RegExp(`${adapter.grantsPath.replaceAll('/', '\\/')}(\\?.*)?$`),
    async (route) => {
      const request = route.request();
      const method = request.method();
      if (method === 'GET') {
        getCount += 1;
        if (gate) await gate;
        await route.fulfill({ status: 200, json: { data: current } });
        return;
      }
      if (method === 'POST' || method === 'DELETE') {
        const body = request.postDataJSON() as UserBody;
        const handler = method === 'POST' ? options.onPost : options.onDelete;
        (method === 'POST' ? posts : deletes).push(body);
        const outcome = handler ? handler(body) : 'ok';
        if (outcome !== 'ok') {
          await route.fulfill({ status: outcome.status, json: outcome.json });
          return;
        }
        if (method === 'POST') {
          const entry = options.directory.flat().find((item) => item.user_id === body.userId);
          current = [...current, grantRecord(body.userId, entry?.full_name ?? 'Unknown user')];
        } else {
          current = current.filter((record) => record.userId !== body.userId);
        }
        await route.fulfill({ status: 200, json: { data: current } });
        return;
      }
      await route.fallback();
    }
  );

  return {
    posts,
    deletes,
    directoryPages,
    gets: () => getCount,
    setGrants: (grants) => {
      current = grants;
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
  await page.getByRole('button', { name: adapter.button, exact: true }).click();
  await expect(page.getByRole('dialog', { name: adapter.title })).toBeVisible();
}

function rowOf(page: Page, name: string): Locator {
  return page.getByRole('listitem').filter({ hasText: name });
}

/** Picks Jordan Blake through the dialog's "Add person" picker. */
async function pickJordan(page: Page, adapter: AdapterConfig): Promise<Locator> {
  await page
    .getByRole('dialog', { name: adapter.title })
    .getByRole('button', { name: 'Choose' })
    .click();
  await page.getByRole('button', { name: /Jordan Blake/ }).click();
  const row = rowOf(page, 'Jordan Blake');
  await expect(row.getByRole('button', { name: 'Grant access' })).toBeVisible();
  return row;
}

const DIRECTORY = [[directoryEntry(JORDAN, 'Jordan Blake', 'Digital Marketing')]];

for (const adapter of ADAPTERS) {
  // Only the grant flow per feature is @smoke (CI's post-merge budget, AGENTS.md "critical flow");
  // the rest run locally with the file.
  test.describe(`${adapter.key} access manager (ui-mocked)`, () => {
    test.beforeEach(async ({ loginAs }) => {
      await loginAs('super_admin');
    });

    test('lists the people with access, each with their identity', async ({ page }) => {
      await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);

      const row = rowOf(page, 'Alex Rivera');
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('alex.rivera@example.com');
      await expect(row).toContainText('Employee');
      await expect(row).toContainText(adapter.rowMeta);
      await expect(row.getByRole('button', { name: 'Actions for Alex Rivera' })).toBeVisible();
      // A person who already has access shows no Save or Grant button until edited.
      await expect(row.getByRole('button', { name: 'Grant access' })).toHaveCount(0);

      await expectNoA11yViolations(page, { include: '[role="dialog"]' });
    });

    test(
      'Add person, then Grant access sends the POST and leaves pending only after the refetch',
      {
        tag: '@smoke',
      },
      async ({ page }) => {
        const stub = await installStub(page, adapter, { directory: DIRECTORY });
        await openManager(page, adapter);
        await expect(rowOf(page, 'Alex Rivera')).toBeVisible();

        const row = await pickJordan(page, adapter);
        // Nothing is sent until the admin presses Grant access.
        expect(stub.posts).toHaveLength(0);

        // Hold the refetch the grant triggers, so the pending state can be observed.
        const release = stub.holdGets();
        const getsBefore = stub.gets();
        await row.getByRole('button', { name: 'Grant access' }).click();
        await expect.poll(() => stub.posts.length).toBe(1);
        expect(stub.posts[0]).toEqual({ userId: JORDAN });

        // The server has the grant, but the row stays pending until the list has refetched.
        await expect.poll(() => stub.gets()).toBeGreaterThan(getsBefore);
        await expect(row).toHaveAttribute('aria-busy', 'true');
        await expect(row.getByRole('button', { name: 'Grant access' })).toBeDisabled();
        await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toHaveCount(0);

        release();
        await expect(page.getByText(`${adapter.subject} saved`, { exact: true })).toBeVisible();
        // Now Jordan is a listed person: a normal row with an actions menu and no Grant button.
        const listed = rowOf(page, 'Jordan Blake');
        await expect(
          listed.getByRole('button', { name: 'Actions for Jordan Blake' })
        ).toBeVisible();
        await expect(listed.getByRole('button', { name: 'Grant access' })).toHaveCount(0);
        await expect(listed).not.toHaveAttribute('aria-busy', 'true');
      }
    );

    test('closing while a grant is pending keeps the dialog open with a message', async ({
      page,
    }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      const manager = page.getByRole('dialog', { name: adapter.title });
      const row = await pickJordan(page, adapter);

      const release = stub.holdGets();
      await row.getByRole('button', { name: 'Grant access' }).click();
      await expect.poll(() => stub.posts.length).toBe(1);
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

    test('Remove access asks first, then sends the DELETE', async ({ page }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      const row = rowOf(page, 'Alex Rivera');

      await row.getByRole('button', { name: 'Actions for Alex Rivera' }).click();
      await page.getByRole('menuitem', { name: 'Remove access' }).click();
      const confirm = page.getByRole('dialog', { name: 'Remove access?' });
      await expect(confirm).toContainText(`Alex Rivera will lose all ${adapter.inlineSubject}.`);
      // Cancelling sends nothing.
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expect(confirm).toHaveCount(0);
      expect(stub.deletes).toHaveLength(0);
      await expect(row).toBeVisible();

      await row.getByRole('button', { name: 'Actions for Alex Rivera' }).click();
      await page.getByRole('menuitem', { name: 'Remove access' }).click();
      await page
        .getByRole('dialog', { name: 'Remove access?' })
        .getByRole('button', { name: 'Remove access' })
        .click();
      await expect.poll(() => stub.deletes.length).toBe(1);
      expect(stub.deletes[0]).toEqual({ userId: ALEX });
      await expect(page.getByText(`${adapter.subject} removed`, { exact: true })).toBeVisible();
      // The refetched list no longer has Alex.
      await expect(rowOf(page, 'Alex Rivera')).toHaveCount(0);
      await expect(page.getByText('No one has access yet')).toBeVisible();
    });

    test.describe('server errors', () => {
      test.use({
        allowedResponses: [
          [/^500 DELETE \/api\/(ats|revenue-forecast|ai-expenses)\/access-grants$/],
          { scope: 'test' },
        ],
      });

      test('a 500 revoking a grant that no longer exists refetches and shows the server state', async ({
        page,
      }) => {
        const stub: { current?: Stub } = {};
        stub.current = await installStub(page, adapter, {
          directory: DIRECTORY,
          onDelete: () => {
            // Another admin already removed the grant: the server has nothing to revoke and
            // answers 500, and the true state is an empty list.
            stub.current?.setGrants([]);
            return { status: 500, json: { error: 'Failed to revoke access.' } };
          },
        });
        await openManager(page, adapter);
        const row = rowOf(page, 'Alex Rivera');

        await row.getByRole('button', { name: 'Actions for Alex Rivera' }).click();
        await page.getByRole('menuitem', { name: 'Remove access' }).click();
        await page
          .getByRole('dialog', { name: 'Remove access?' })
          .getByRole('button', { name: 'Remove access' })
          .click();
        await expect.poll(() => stub.current?.deletes.length).toBe(1);

        await expect(
          page.getByText(`Failed to update ${adapter.inlineSubject}`, { exact: true })
        ).toBeVisible();
        // The failure still refetched: the list shows what the server holds, not a stale row.
        await expect(rowOf(page, 'Alex Rivera')).toHaveCount(0);
        await expect(page.getByText('No one has access yet')).toBeVisible();
        await expect(page.getByText(`${adapter.subject} removed`, { exact: true })).toHaveCount(0);
      });
    });

    test('a 409 on grant refetches and shows the server state with the conflict notice', async ({
      page,
    }) => {
      const stub: { current?: Stub } = {};
      stub.current = await installStub(page, adapter, {
        directory: DIRECTORY,
        onPost: () => {
          // Another admin granted Jordan first.
          stub.current?.setGrants([
            grantRecord(ALEX, 'Alex Rivera'),
            grantRecord(JORDAN, 'Jordan Blake'),
          ]);
          return { status: 409, json: { error: 'Already has access.' } };
        },
      });
      await openManager(page, adapter);
      const manager = page.getByRole('dialog', { name: adapter.title });

      const row = await pickJordan(page, adapter);
      await row.getByRole('button', { name: 'Grant access' }).click();
      await expect.poll(() => stub.current?.posts.length).toBe(1);

      await expect(manager.locator('output')).toHaveText(
        "Someone else changed Jordan Blake's access. Review it and save again."
      );
      await expect(manager.getByRole('button', { name: 'Reload' })).toHaveCount(0);
      // The draft is gone and Jordan is listed as the server has him: a normal row, no Grant.
      const listed = rowOf(page, 'Jordan Blake');
      await expect(listed).toHaveCount(1);
      await expect(listed.getByRole('button', { name: 'Actions for Jordan Blake' })).toBeVisible();
      await expect(listed.getByRole('button', { name: 'Grant access' })).toHaveCount(0);
    });

    test('closing with an unsaved draft asks to discard, and Discard sends nothing', async ({
      page,
    }) => {
      const stub = await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      await pickJordan(page, adapter);

      // Esc asks first; Cancel keeps the draft.
      await page.keyboard.press('Escape');
      const confirm = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
      await expect(confirm).toBeVisible();
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expect(confirm).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: adapter.title })).toBeVisible();
      await expect(
        rowOf(page, 'Jordan Blake').getByRole('button', { name: 'Grant access' })
      ).toBeVisible();

      await page.keyboard.press('Escape');
      await page
        .getByRole('dialog', { name: 'Discard unsaved changes?' })
        .getByRole('button', { name: 'Discard' })
        .click();
      await expect(page.getByRole('dialog', { name: adapter.title })).toHaveCount(0);

      // Reopened: the draft is gone and nothing was sent.
      await page.getByRole('button', { name: adapter.button, exact: true }).click();
      await expect(rowOf(page, 'Alex Rivera')).toBeVisible();
      await expect(rowOf(page, 'Jordan Blake')).toHaveCount(0);
      expect(stub.posts).toHaveLength(0);
    });

    test('a clean manager closes without asking', async ({ page }) => {
      await installStub(page, adapter, { directory: DIRECTORY });
      await openManager(page, adapter);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: adapter.title })).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: 'Discard unsaved changes?' })).toHaveCount(0);
    });
  });
}

test.describe('Revenue Forecast picker (ui-mocked)', { tag: '@smoke' }, () => {
  const adapter = ADAPTERS[1] as AdapterConfig;

  test.beforeEach(async ({ loginAs }) => {
    await loginAs('super_admin');
  });

  test('offers a Digital Marketing person from directory page 2 and not an Operations person', async ({
    page,
  }) => {
    const stub = await installStub(page, adapter, {
      // The server's rule is a substring match on the department name, which the directory API
      // cannot filter on, so the picker reads every page. Jordan is only on page 2.
      directory: [
        [directoryEntry(CASEY, 'Casey Morgan', 'Operations')],
        [directoryEntry(JORDAN, 'Jordan Blake', 'Digital Marketing')],
      ],
    });
    await openManager(page, adapter);

    await page
      .getByRole('dialog', { name: adapter.title })
      .getByRole('button', { name: 'Choose' })
      .click();
    await expect(page.getByRole('button', { name: /Jordan Blake/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Casey Morgan/ })).toHaveCount(0);
    expect(stub.directoryPages).toContain(2);

    // Picking the page-2 person adds a draft row that can be granted.
    await page.getByRole('button', { name: /Jordan Blake/ }).click();
    await expect(
      rowOf(page, 'Jordan Blake').getByRole('button', { name: 'Grant access' })
    ).toBeVisible();
  });
});

test.describe('Access manager at 390px (ui-mocked)', { tag: '@smoke' }, () => {
  const adapter = ADAPTERS[0] as AdapterConfig;

  test.beforeEach(async ({ loginAs }) => {
    await loginAs('super_admin');
  });

  test('works at 390px and has no serious accessibility violations', async ({ page }, testInfo) => {
    await installStub(page, adapter, { directory: DIRECTORY });
    await page.setViewportSize({ width: 390, height: 844 });
    await openManager(page, adapter);
    // A draft row shows its Cancel and Grant access buttons in the narrow layout.
    const row = await pickJordan(page, adapter);
    await expect(row.getByRole('button', { name: 'Cancel' })).toBeVisible();

    const dialog = page.getByRole('dialog', { name: adapter.title });
    const box = await dialog.boundingBox();
    expect(box?.width ?? 0).toBeLessThanOrEqual(390);
    // No horizontal overflow inside the dialog.
    const overflow = await dialog.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    await expectNoA11yViolations(page, { include: '[role="dialog"]' });
    await page.screenshot({
      path: testInfo.outputPath('access-manager-single-scope-390.png'),
      fullPage: false,
    });
    await testInfo.attach('access-manager-single-scope-390', {
      path: testInfo.outputPath('access-manager-single-scope-390.png'),
      contentType: 'image/png',
    });
  });
});
