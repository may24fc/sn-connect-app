// Validation layer: ui-mocked. The admin Announcements list (/admin/announcements) against a
// stubbed /api/announcements: rows and whole-dataset stats render, search reaches the API,
// pin is optimistic and persists, archive removes the row, and the create and archive
// entry points link to their pages.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

// `next dev` compiles each route on first visit, so the first heading can take a while.
const ROUTE_READY = { timeout: 90_000 };

type Status = 'draft' | 'scheduled' | 'published' | 'archived';

interface Row {
  id: string;
  title: string;
  status: Status;
  is_pinned: boolean;
}

function record(row: Row) {
  return {
    id: row.id,
    title: row.title,
    content: `${row.title} details`,
    excerpt: null,
    category: 'hr_updates',
    priority: 'normal',
    status: row.status,
    published_at: row.status === 'published' ? '2026-12-01T00:00:00.000Z' : null,
    expires_at: null,
    target_roles: [],
    target_departments: [],
    target_employees: [],
    is_pinned: row.is_pinned,
    allow_comments: true,
    has_attachments: false,
    author_id: 'admin-1',
    read_count: 4,
    created_at: '2026-11-20T00:00:00.000Z',
    updated_at: '2026-11-20T00:00:00.000Z',
    deleted_at: null,
  };
}

/** A tiny announcements API: the list excludes archived rows, as the real default list does. */
async function stubAnnouncements(page: Page) {
  const rows: Array<Row> = [
    {
      id: 'ann-benefits',
      title: 'Benefits enrollment opens',
      status: 'published',
      is_pinned: false,
    },
    { id: 'ann-holiday', title: 'Holiday schedule draft', status: 'draft', is_pinned: false },
    { id: 'ann-policy', title: 'Updated leave policy', status: 'published', is_pinned: true },
  ];
  const listSearches: Array<string | null> = [];
  const writes: Array<string> = [];

  await page.route(/\/api\/announcements\?.*$/, async (route) => {
    const search = new URL(route.request().url()).searchParams.get('search');
    listSearches.push(search);
    const visible = rows.filter(
      (row) =>
        row.status !== 'archived' &&
        (!search || row.title.toLowerCase().includes(search.toLowerCase()))
    );
    const live = rows.filter((row) => row.status !== 'archived');
    await route.fulfill({
      json: {
        data: visible.map(record),
        pagination: { page: 1, pageSize: 25, total: visible.length, totalPages: 1 },
        stats: {
          total: live.length,
          draft: live.filter((row) => row.status === 'draft').length,
          scheduled: live.filter((row) => row.status === 'scheduled').length,
          published: live.filter((row) => row.status === 'published').length,
          archived: rows.length - live.length,
        },
      },
    });
  });

  await page.route(/\/api\/announcements\/[^/?]+\/(pin|archive)$/, async (route) => {
    const request = route.request();
    const [, id, action] = new URL(request.url()).pathname.match(
      /\/api\/announcements\/([^/]+)\/(pin|archive)$/
    ) ?? ['', '', ''];
    const row = rows.find((candidate) => candidate.id === id);
    if (!row) return route.fulfill({ status: 404, json: { error: 'Not found' } });
    writes.push(`${request.method()} ${action} ${id}`);
    if (action === 'pin') row.is_pinned = request.method() === 'POST';
    else row.status = 'archived';
    await route.fulfill({ json: { data: record(row) } });
  });

  return { listSearches, writes };
}

function statValue(page: Page, label: string) {
  return page
    .locator('div.space-y-1')
    .filter({ has: page.getByText(label, { exact: true }) })
    .last();
}

function row(page: Page, title: string) {
  return page.getByRole('row').filter({ hasText: title });
}

test.describe('Admin Announcements list', () => {
  test('lists announcements with whole-dataset stats and links to create and archive', async ({
    page,
    loginAs,
    capture,
  }) => {
    test.setTimeout(240_000);
    const api = await stubAnnouncements(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginAs('admin');
    await page.goto('/admin/announcements', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Announcements', exact: true })).toBeVisible(
      ROUTE_READY
    );

    await expect(row(page, 'Benefits enrollment opens')).toContainText('Published');
    await expect(row(page, 'Holiday schedule draft')).toContainText('Draft');
    await expect(row(page, 'Updated leave policy')).toBeVisible();
    await expect(statValue(page, 'Total')).toContainText('3');
    await expect(statValue(page, 'Drafts')).toContainText('1');
    await expect(statValue(page, 'Published')).toContainText('2');

    await expect(page.getByRole('link', { name: 'Create New' })).toHaveAttribute(
      'href',
      '/admin/announcements/new'
    );
    await page.getByRole('button', { name: 'Actions' }).click();
    await expect(page.getByRole('menuitem', { name: 'View Archive' })).toHaveAttribute(
      'href',
      '/admin/announcements/archive'
    );
    await page.keyboard.press('Escape');
    await capture('admin-announcements-list');

    // Search is sent to the API and the list shows only the matches.
    await page.getByPlaceholder('Search announcements').fill('leave');
    await expect(row(page, 'Updated leave policy')).toBeVisible();
    await expect(row(page, 'Benefits enrollment opens')).toHaveCount(0);
    expect(api.listSearches).toContain('leave');
  });

  test('pin persists and archive removes the row and updates the stats', async ({
    page,
    loginAs,
  }) => {
    test.setTimeout(240_000);
    const api = await stubAnnouncements(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginAs('admin');
    await page.goto('/admin/announcements', { waitUntil: 'domcontentloaded' });
    const benefits = row(page, 'Benefits enrollment opens');
    await expect(benefits).toBeVisible(ROUTE_READY);

    await benefits.getByRole('button', { name: 'Pin' }).click();
    await expect(page.getByText('Pinned', { exact: true })).toBeVisible();
    await expect(benefits.getByRole('button', { name: 'Unpin' })).toBeVisible();
    expect(api.writes).toContain('POST pin ann-benefits');

    await row(page, 'Holiday schedule draft').getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByText('Announcement archived')).toBeVisible();
    await expect(row(page, 'Holiday schedule draft')).toHaveCount(0);
    await expect(statValue(page, 'Total')).toContainText('2');
    await expect(statValue(page, 'Drafts')).toContainText('0');
    expect(api.writes).toContain('POST archive ann-holiday');
    // The pin survived the refetch that followed the archive.
    await expect(benefits.getByRole('button', { name: 'Unpin' })).toBeVisible();
  });
});
