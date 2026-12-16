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
  it('reads past a full page by keyset, so the view never stops at the max-rows limit', async () => {
    const rows: Array<ScopeAccessGrantRow> = Array.from(
      { length: SCOPE_GRANT_PAGE_SIZE + 1 },
      (_unused, index) => ({
        id: `row-${String(index).padStart(5, '0')}`,
        userId: index === SCOPE_GRANT_PAGE_SIZE ? JORDAN : ALEX,
        scope: index === SCOPE_GRANT_PAGE_SIZE ? 'volume_points' : 'client_tracker',
      })
    );
    const readPage = vi.fn(async ({ afterId, limit }: { afterId: string | null; limit: number }) =>
      rows.filter((row) => afterId === null || row.id > afterId).slice(0, limit)
    );

    const { people } = await loadScopeAccessPeople({
      admin: adminClient(),
      scopes: SCOPES,
      readPage,
    });

    expect(readPage).toHaveBeenCalledTimes(2);
    expect(readPage.mock.calls[1]?.[0]).toMatchObject({
      afterId: rows[SCOPE_GRANT_PAGE_SIZE - 1]?.id,
    });
    expect(people.map((p) => p.fullName)).toEqual(['Alex Rivera', 'Jordan Blake']);
    expect(people.find((p) => p.userId === JORDAN)?.grants).toEqual([{ scopeId: 'volume_points' }]);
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
