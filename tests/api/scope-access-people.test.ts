import { createHash } from 'node:crypto';
import {
  SCOPE_GRANT_PAGE_SIZE,
  type ScopeAccessGrantRow,
  computeScopeAccessVersion,
  loadScopeAccessPeople,
} from '@/lib/access/scope-access-people';
import { describe, expect, it, vi } from 'vitest';

const md5 = (value: string) => createHash('md5').update(value).digest('hex');

const ALEX = '22222222-2222-4222-8222-222222222222';
const JORDAN = '33333333-3333-4333-8333-333333333333';
const CASEY = '44444444-4444-4444-8444-444444444444';

const SCOPES = [
  { id: 'client_tracker', label: 'Outreach Tracker' },
  { id: 'portal_reminders', label: 'Portal Reminders' },
  { id: 'volume_points', label: 'Volume Points' },
] as const;

const DIRECTORY: Record<string, { full_name: string; email: string }> = {
  [ALEX]: { full_name: 'Alex Rivera', email: 'alex.rivera@example.com' },
  [JORDAN]: { full_name: 'Jordan Blake', email: 'jordan.blake@example.com' },
  [CASEY]: { full_name: 'Casey Morgan', email: 'casey.morgan@example.com' },
};

/** An admin client answering the profile lookups (`users`, `employee_directory`). */
function adminClient() {
  return {
    from: (table: string) => {
      let ids: Array<string> = [];
      const chain = {
        select: () => chain,
        in: (_column: string, values: Array<string>) => {
          ids = values;
          return chain;
        },
        is: () => chain,
        // biome-ignore lint/suspicious/noThenProperty: a PostgREST builder is awaited directly.
        then: (resolve: (value: unknown) => void) =>
          resolve({
            error: null,
            data:
              table === 'users'
                ? ids.map((id) => ({ id, role: 'employee' }))
                : ids.map((id) => ({
                    user_id: id,
                    ...DIRECTORY[id],
                    position: null,
                    department_name: 'Marketing',
                    avatar_url: null,
                  })),
          }),
      };
      return chain;
    },
  } as never;
}

describe('computeScopeAccessVersion', () => {
  it('is md5 of the empty string for no rows (the SQL empty set)', () => {
    expect(computeScopeAccessVersion([])).toBe('d41d8cd98f00b204e9800998ecf8427e');
  });

  it('is md5 of id:scope pairs sorted by id and joined with commas, in any input order', () => {
    const rows = [
      { id: 'b0000000-0000-4000-8000-000000000002', scope: 'volume_points' },
      { id: 'a0000000-0000-4000-8000-000000000001', scope: 'client_tracker' },
    ];
    const expected = md5(
      'a0000000-0000-4000-8000-000000000001:client_tracker,b0000000-0000-4000-8000-000000000002:volume_points'
    );
    expect(computeScopeAccessVersion(rows)).toBe(expected);
    expect(computeScopeAccessVersion([...rows].reverse())).toBe(expected);
  });

  it('changes when a row is replaced by a new row for the same scope', () => {
    const before = computeScopeAccessVersion([{ id: 'a1', scope: 'meta_leads' }]);
    const after = computeScopeAccessVersion([{ id: 'a2', scope: 'meta_leads' }]);
    expect(after).not.toBe(before);
  });
});

describe('loadScopeAccessPeople', () => {
  /** Serves rows ordered by (userId, id), strictly after the cursor, like the route readers. */
  function pager(rows: Array<ScopeAccessGrantRow>) {
    const sorted = [...rows].sort((x, y) =>
      x.userId === y.userId ? (x.id < y.id ? -1 : 1) : x.userId < y.userId ? -1 : 1
    );
    return vi.fn(
      async ({
        after,
        limit,
      }: {
        after: { userId: string; id: string } | null;
        limit: number;
      }) =>
        sorted
          .filter(
            (row) =>
              after === null ||
              row.userId > after.userId ||
              (row.userId === after.userId && row.id > after.id)
          )
          .slice(0, limit)
    );
  }

  it('reads past a full page by a (user, id) keyset, so the view never stops at max-rows', async () => {
    // 1,000 rows for Alex fill the first page; Jordan's row is on the second.
    const rows: Array<ScopeAccessGrantRow> = [
      ...Array.from({ length: SCOPE_GRANT_PAGE_SIZE }, (_unused, index) => ({
        id: `row-${String(index).padStart(5, '0')}`,
        userId: ALEX,
        scope: 'client_tracker',
      })),
      { id: 'row-00000', userId: JORDAN, scope: 'volume_points' },
    ];
    const readPage = pager(rows);
    const result = await loadScopeAccessPeople({ admin: adminClient(), scopes: SCOPES, readPage });

    expect(readPage).toHaveBeenCalledTimes(2);
    expect(readPage.mock.calls[1]?.[0]).toMatchObject({
      after: { userId: ALEX, id: `row-${String(SCOPE_GRANT_PAGE_SIZE - 1).padStart(5, '0')}` },
    });
    expect(result.truncated).toBe(false);
    expect(result.people.map((p) => p.fullName)).toEqual(['Alex Rivera', 'Jordan Blake']);
  });

  it('caps the people and says so, keeping every listed person complete', async () => {
    const rows: Array<ScopeAccessGrantRow> = [
      { id: 'a1', userId: ALEX, scope: 'client_tracker' },
      { id: 'a2', userId: ALEX, scope: 'volume_points' },
      { id: 'j1', userId: JORDAN, scope: 'portal_reminders' },
      { id: 'c1', userId: CASEY, scope: 'client_tracker' },
    ];
    const result = await loadScopeAccessPeople({
      admin: adminClient(),
      scopes: SCOPES,
      readPage: pager(rows),
      maxPeople: 2,
    });
    expect(result.truncated).toBe(true);
    // The first two people in (user id) order, each with all of their grants.
    expect(result.people.map((p) => p.userId).sort()).toEqual([ALEX, JORDAN]);
    expect(result.people.find((p) => p.userId === ALEX)?.grants).toEqual([
      { scopeId: 'client_tracker' },
      { scopeId: 'volume_points' },
    ]);
  });

  it('is not truncated at exactly the cap', async () => {
    const rows: Array<ScopeAccessGrantRow> = [
      { id: 'a1', userId: ALEX, scope: 'client_tracker' },
      { id: 'j1', userId: JORDAN, scope: 'portal_reminders' },
    ];
    const result = await loadScopeAccessPeople({
      admin: adminClient(),
      scopes: SCOPES,
      readPage: pager(rows),
      maxPeople: 2,
    });
    expect(result.truncated).toBe(false);
    expect(result.people).toHaveLength(2);
  });

  it('stops after a bounded number of pages and leaves out a possibly partial last person', async () => {
    // A misbehaving reader that always returns a full page for new people: the loader
    // must still stop (maxPeople 1, 3 scopes -> ceil(2 * 3 / 1000) = 1 page).
    const readPage = vi.fn(async () =>
      Array.from({ length: SCOPE_GRANT_PAGE_SIZE }, (_unused, index) => ({
        id: `x${index}`,
        userId: ALEX,
        scope: 'client_tracker',
      }))
    );
    const result = await loadScopeAccessPeople({
      admin: adminClient(),
      scopes: SCOPES,
      readPage,
      maxPeople: 1,
    });
    expect(readPage).toHaveBeenCalledTimes(1);
    expect(result.truncated).toBe(true);
    expect(result.people).toEqual([]);
  });

  it('lists grants in scope order and sorts people by name', async () => {
    const readPage = vi.fn(async () => [
      { id: 'r1', userId: JORDAN, scope: 'volume_points' },
      { id: 'r2', userId: JORDAN, scope: 'client_tracker' },
      { id: 'r3', userId: CASEY, scope: 'portal_reminders' },
    ]);
    const { scopes, people, truncated } = await loadScopeAccessPeople({
      admin: adminClient(),
      scopes: SCOPES,
      readPage,
    });
    expect(scopes).toEqual(SCOPES);
    expect(truncated).toBe(false);
    expect(people.map((p) => p.fullName)).toEqual(['Casey Morgan', 'Jordan Blake']);
    expect(people[1]?.grants).toEqual([
      { scopeId: 'client_tracker' },
      { scopeId: 'volume_points' },
    ]);
    expect(people[1]?.version).toBe(md5('r1:volume_points,r2:client_tracker'));
  });

  it('returns exactly the requested person, with no grants and the empty version', async () => {
    const readPage = vi.fn(async () => []);
    const { people } = await loadScopeAccessPeople({
      admin: adminClient(),
      scopes: SCOPES,
      readPage,
      onlyUserId: ALEX,
    });
    expect(readPage.mock.calls[0]?.[0]).toMatchObject({ onlyUserId: ALEX });
    expect(people).toHaveLength(1);
    expect(people[0]).toMatchObject({
      userId: ALEX,
      fullName: 'Alex Rivera',
      grants: [],
      version: 'd41d8cd98f00b204e9800998ecf8427e',
    });
  });
});
