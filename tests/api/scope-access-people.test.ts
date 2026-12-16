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
    expect(result.people.map((p) => p.fullName)).toEqual(['Alex Rivera', 'Jordan Blake']);
  });

  it('returns every holder past 500 people, including one sorted last, with a revocable version', async () => {
    // 600 holders; Sam's id sorts after everyone else's, so Sam is on the last page and
    // would be the first person a cap left out.
    const SAM = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const rows: Array<ScopeAccessGrantRow> = [
      ...Array.from({ length: 600 }, (_unused, index) => {
        const userId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
        return [
          { id: `a-${index}`, userId, scope: 'client_tracker' },
          { id: `b-${index}`, userId, scope: 'volume_points' },
        ];
      }).flat(),
      { id: 's2', userId: SAM, scope: 'volume_points' },
      { id: 's1', userId: SAM, scope: 'client_tracker' },
    ];
    const readPage = pager(rows);
    const result = await loadScopeAccessPeople({ admin: adminClient(), scopes: SCOPES, readPage });

    // 1,202 rows: one full page, then a short second page that ends the read.
    expect(readPage).toHaveBeenCalledTimes(2);
    expect(result.people).toHaveLength(601);
    expect(result).not.toHaveProperty('truncated');
    const sam = result.people.find((person) => person.userId === SAM);
    expect(sam?.grants).toEqual([{ scopeId: 'client_tracker' }, { scopeId: 'volume_points' }]);
    // The token set_*_access_grants compares against, so a revoke from the dialog is accepted.
    expect(sam?.version).toBe(md5('s1:client_tracker,s2:volume_points'));
  });

  it('throws at the page bound instead of returning a partial list', async () => {
    let next = 0;
    const readPage = vi.fn(async () =>
      Array.from({ length: SCOPE_GRANT_PAGE_SIZE }, () => {
        next += 1;
        return {
          id: 'row',
          userId: `00000000-0000-4000-8000-${String(next).padStart(12, '0')}`,
          scope: 'client_tracker',
        };
      })
    );
    await expect(
      loadScopeAccessPeople({ admin: adminClient(), scopes: SCOPES, readPage, maxPages: 3 })
    ).rejects.toThrow('scope_access_page_bound_reached');
    expect(readPage).toHaveBeenCalledTimes(3);
  });

  it('throws when a reader returns rows that do not advance the cursor', async () => {
    const readPage = vi.fn(async () =>
      Array.from({ length: SCOPE_GRANT_PAGE_SIZE }, (_unused, index) => ({
        id: `x${String(index).padStart(4, '0')}`,
        userId: ALEX,
        scope: 'client_tracker',
      }))
    );
    await expect(
      loadScopeAccessPeople({ admin: adminClient(), scopes: SCOPES, readPage })
    ).rejects.toThrow('scope_access_page_not_advancing');
    expect(readPage).toHaveBeenCalledTimes(2);
  });

  it('lists grants in scope order and sorts people by name', async () => {
    const readPage = vi.fn(async () => [
      { id: 'r1', userId: JORDAN, scope: 'volume_points' },
      { id: 'r2', userId: JORDAN, scope: 'client_tracker' },
      { id: 'r3', userId: CASEY, scope: 'portal_reminders' },
    ]);
    const { scopes, people } = await loadScopeAccessPeople({
      admin: adminClient(),
      scopes: SCOPES,
      readPage,
    });
    expect(scopes).toEqual(SCOPES);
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
