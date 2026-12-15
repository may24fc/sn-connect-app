# Keyset paging for stable reads

Read a large result in pages with `id > last id seen` and an `ORDER BY id`, not with an offset, so a change between page requests cannot make you skip a row.

## What it is

Offset paging asks for "rows 1,000 to 1,999". Keyset paging (also called cursor or seek paging) asks for "the next 1,000 rows after the last one I saw": `WHERE id > $last ORDER BY id LIMIT 1000`. The cursor is a value from the data, so it means the same thing whatever else changed between requests. You stop when a page comes back with fewer rows than the page size.

## Why it matters

An offset is a count of rows from the start *as the table looks when the request runs*. If a row on an earlier page is deleted, or stops matching your filter (a soft delete, a revoke), every later row shifts up by one and the next page starts one row late. One row is silently skipped, and nothing errors. A read that must be complete, such as "every active grant, so I can compute each person's version", ends up with a hole that shows up later as a token that no longer matches the database.

Rows *added* during a keyset read can still be missed or seen, depending on where their ids fall; the pattern gives a stable view of the rows that existed and kept matching, not a snapshot. If you need a true snapshot, read inside one transaction.

## When not to use it

- When users jump to "page 7" of a listing. Keyset paging has no random access.
- When the sort key is not unique or not the order you need. Order by a unique column, or add one as a tie-breaker, and compare on the same pair.
- When the whole result fits in one request comfortably under the API's row limit.

## How we apply it in this codebase

- PostgREST returns at most `max-rows` (1,000 by default) per request, so a loader that must be complete pages through it. Order by the primary key, ask for `.gt('id', lastId)` after the first page, and stop on a short page.
- Keep the page size equal to the API limit as a named constant, so a short page really means "the end" and not "the server clipped it".
- Filter in the database (`is('deleted_at', null)`, `in('platform_id', ...)`), not after reading, so the cursor walks only rows you care about.
- Test it with a fake data source whose table can change between requests: serve page 1, revoke a row it already returned, serve page 2, and assert nothing was skipped. Assert on the downstream value that matters (a version token), not just the row count.

Source: apps/web/src/app/api/marketing/access-grants/_people.ts:142-155 @ 6cd81fb8
```ts
  let lastId: string | null = null;
  for (;;) {
    let query = admin
      .from('marketing_access_grants')
      .select('id, user_id, platform_id, can_submit, can_view_overview')
      .is('deleted_at', null)
      .in('platform_id', [...activeScopeIds]);
    if (onlyUserId) {
      query = query.eq('user_id', onlyUserId);
    }
    if (lastId) {
      query = query.gt('id', lastId);
    }
    const { data, error } = await query.order('id', { ascending: true }).limit(GRANT_PAGE_SIZE);
```

## Seen in

- [Unified access manager, pattern 4](../2026-12-15-unified-access-manager/04-patterns.md#4-keyset-paging-for-stable-reads-new): the people view first paged with `range()` offsets; review round 2 found that a revoke between pages skipped a person's grant, and the fix pages by `id`.

## References

- Use The Index, Luke, "Paging Through Results" (seek method vs offset): https://use-the-index-luke.com/sql/partial-results/fetch-next-page
- PostgREST, pagination and count, from the official docs source (the rendered docs.postgrest.org page rate-limits automated link checks): https://github.com/PostgREST/postgrest/blob/main/docs/references/api/pagination_count.rst
- PostgreSQL, `LIMIT` and `OFFSET`: https://www.postgresql.org/docs/current/queries-limit.html
