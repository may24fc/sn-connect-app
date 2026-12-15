import {
  GRANT_PAGE_SIZE,
  computeMarketingAccessVersion,
  loadMarketingAccessPeople,
} from '@/app/api/marketing/access-grants/_people';
import { describe, expect, it } from 'vitest';

/**
 * The people view pages through grants (PostgREST stops at max-rows, 1,000 on
 * Supabase). A fake admin client serves the tables and records each grant request,
 * so the test can cross a page boundary without a database.
 */

const META = '00000000-0000-4000-8000-00000000000a';
const TIKTOK = '00000000-0000-4000-8000-00000000000b';
const ALEX = '22222222-2222-4222-8222-222222222222';
const SAM = '33333333-3333-4333-8333-333333333333';

interface GrantRow {
  id: string;
  user_id: string;
  platform_id: string | null;
  can_submit: boolean;
  can_view_overview: boolean;
  deleted_at: string | null;
}

interface GrantRequest {
  filters: Array<[string, string, unknown]>;
  order: string | null;
  limit: number | null;
  /** The keyset cursor (`id > after`), or null on the first page. */
  after: string | null;
}

function grantId(index: number): string {
  return `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`;
}

/**
 * `afterRequest` runs after each grant page is served, so a test can change the
 * table between pages (as a concurrent revoke would).
 */
function fakeAdmin(
  initial: ReadonlyArray<GrantRow>,
  afterRequest?: (grants: GrantRow[], requestIndex: number) => void
) {
  const grants = initial.map((row) => ({ ...row }));
  const grantRequests: GrantRequest[] = [];

  function from(table: string) {
    const request: GrantRequest = { filters: [], order: null, limit: null, after: null };
    const resolve = (): { data: unknown[]; error: null } => {
      if (table === 'marketing_platforms') {
        return {
          data: [
            { id: META, name: 'Meta Ads' },
            { id: TIKTOK, name: 'TikTok Ads' },
          ],
          error: null,
        };
      }
      if (table !== 'marketing_access_grants') return { data: [], error: null };
      grantRequests.push(request);
      let rows = [...grants];
      for (const [kind, column, value] of request.filters) {
        rows = rows.filter((row) => {
          const cell = row[column as keyof GrantRow];
          if (kind === 'is') return cell === value;
          if (kind === 'eq') return cell === value;
          if (kind === 'in') return (value as unknown[]).includes(cell);
          return true;
        });
      }
      const after = request.after;
      if (after !== null) rows = rows.filter((row) => row.id > after);
      if (request.order === 'id') rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      if (request.limit !== null) rows = rows.slice(0, request.limit);
      const served = rows.map((row) => ({ ...row }));
      afterRequest?.(grants, grantRequests.length - 1);
      return { data: served, error: null };
    };
    const builder = {
      select: () => builder,
      is: (column: string, value: unknown) => {
        request.filters.push(['is', column, value]);
        return builder;
      },
      eq: (column: string, value: unknown) => {
        request.filters.push(['eq', column, value]);
        return builder;
      },
      in: (column: string, value: unknown) => {
        request.filters.push(['in', column, value]);
        return builder;
      },
      not: () => builder,
      order: (column: string) => {
        request.order = column;
        return builder;
      },
      gt: (column: string, value: string) => {
        if (column === 'id') request.after = value;
        return builder;
      },
      limit: (count: number) => {
        request.limit = count;
        return builder;
      },
      // biome-ignore lint/suspicious/noThenProperty: a thenable stands in for the query builder.
      then: (onFulfilled: (value: { data: unknown[]; error: null }) => unknown) =>
        Promise.resolve(resolve()).then(onFulfilled),
    };
    return builder;
  }

  return { client: { from } as never, grantRequests };
}

/** `count` active rows: Alex holds the first `alexRows`, Sam the rest, alternating platforms. */
function grantsAcrossUsers(count: number, alexRows: number): GrantRow[] {
  return Array.from({ length: count }, (_value, index) => ({
    id: grantId(index),
    user_id: index < alexRows ? ALEX : SAM,
    platform_id: index % 2 === 0 ? META : TIKTOK,
    can_submit: index % 3 !== 0,
    can_view_overview: index % 5 !== 0,
    deleted_at: null,
  }));
}

describe('loadMarketingAccessPeople paging', () => {
  it('reads every page past the max-rows limit, in id order, before building versions', async () => {
    const rows = grantsAcrossUsers(GRANT_PAGE_SIZE + 3, GRANT_PAGE_SIZE - 1);
    const { client, grantRequests } = fakeAdmin([...rows].reverse());

    const { people } = await loadMarketingAccessPeople(client);

    // Page 2 starts after the last id of page 1 (keyset), not at an offset.
    const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(grantRequests.map((request) => request.after)).toEqual([
      null,
      sorted[GRANT_PAGE_SIZE - 1]?.id,
    ]);
    expect(grantRequests.every((request) => request.limit === GRANT_PAGE_SIZE)).toBe(true);
    expect(grantRequests.every((request) => request.order === 'id')).toBe(true);

    const sam = people.find((person) => person.userId === SAM);
    const samRows = rows.filter((row) => row.user_id === SAM);
    // Sam's rows straddle the page boundary; the version covers all of them.
    expect(samRows).toHaveLength(4);
    expect(sam?.version).toBe(
      computeMarketingAccessVersion(
        samRows.map((row) => ({
          id: row.id,
          platformId: row.platform_id ?? '',
          canSubmit: row.can_submit,
          canViewOverview: row.can_view_overview,
        }))
      )
    );
    expect(people.map((person) => person.userId).sort()).toEqual([ALEX, SAM]);
  });

  it('stops after a short page, and asks for one more after an exactly full one', async () => {
    const short = fakeAdmin(grantsAcrossUsers(5, 5));
    await loadMarketingAccessPeople(short.client);
    expect(short.grantRequests).toHaveLength(1);

    const full = fakeAdmin(grantsAcrossUsers(GRANT_PAGE_SIZE, GRANT_PAGE_SIZE));
    await loadMarketingAccessPeople(full.client);
    expect(full.grantRequests).toHaveLength(2);
  });

  it('skips no grant when a row on an earlier page is revoked between requests', async () => {
    const rows = grantsAcrossUsers(GRANT_PAGE_SIZE + 3, GRANT_PAGE_SIZE - 1);
    // After page 1 is served, revoke a row that page 1 already returned. With offset
    // paging, page 2 would start one row later and miss the first of Sam's rows.
    const { client } = fakeAdmin(rows, (grants, requestIndex) => {
      const first = grants.find((row) => row.id === grantId(0));
      if (requestIndex === 0 && first) first.deleted_at = '2026-12-15T00:00:00Z';
    });

    const { people } = await loadMarketingAccessPeople(client);

    const sam = people.find((person) => person.userId === SAM);
    const samRows = rows.filter((row) => row.user_id === SAM);
    expect(samRows).toHaveLength(4);
    expect(sam?.version).toBe(
      computeMarketingAccessVersion(
        samRows.map((row) => ({
          id: row.id,
          platformId: row.platform_id ?? '',
          canSubmit: row.can_submit,
          canViewOverview: row.can_view_overview,
        }))
      )
    );
  });

  it('filters to active rows on active platforms in the database', async () => {
    const { client, grantRequests } = fakeAdmin([
      ...grantsAcrossUsers(2, 2),
      {
        id: grantId(900),
        user_id: SAM,
        platform_id: '99999999-9999-4999-8999-999999999999',
        can_submit: true,
        can_view_overview: true,
        deleted_at: null,
      },
      {
        id: grantId(901),
        user_id: SAM,
        platform_id: META,
        can_submit: true,
        can_view_overview: true,
        deleted_at: '2026-12-01T00:00:00Z',
      },
    ]);

    const { people } = await loadMarketingAccessPeople(client);

    expect(grantRequests[0]?.filters).toEqual(
      expect.arrayContaining([
        ['is', 'deleted_at', null],
        ['in', 'platform_id', [META, TIKTOK]],
      ])
    );
    expect(people.map((person) => person.userId)).toEqual([ALEX]);
  });
});
