# 05. Testing

## What was run, and by whom

Two kinds of evidence appear below. Keep them apart:

- **Reported:** results recorded in PR bodies and `docs/features/uhp-outreach-import/task-tracker.md` by the agents that built each PR, on their branch's commit, against **local** Supabase. I did not re-run these.
- **Re-run for this case study:** on 2026-12-10, I ran the 12 Vitest files that need no database against `main` at `984ed816` (from the primary checkout, which was at the same commit). Nothing that needs local Supabase, a browser or a database password was run for this document.

The repo labels browser and integration evidence by **validation layer** (`AGENTS.md`, "Validation layers"):

| Layer | What it proves | What it does not prove |
|---|---|---|
| unit / mocked API (Vitest) | Pure rules, route logic with a faked Supabase client | Real SQL, RLS, triggers, Storage |
| `ui-mocked` (Playwright, stubbed `/api/`) | Rendering, interaction, responsive layout | Handlers, Zod, auth, database |
| `real-stack` (Playwright, port 3003, local Supabase, no stubs) | The full request path, including RLS and triggers | Production data or configuration |
| `rls` (`pnpm test:rls`) | Table policies, triggers and grants for real sessions through PostgREST | UI |
| two-session SQL | Lock ordering under real concurrency | Anything above the database |

## Tests added, by PR

| PR | File | Layer | What it covers |
|---|---|---|---|
| PR1 #34 | `tests/lib/uhp-import.test.ts` | unit | Classification (strong, name, batch duplicate, match cap), fill-blank patch, constants |
| | `tests/api/uhp-client-import-route.test.ts` | mocked API | 401/403, validation, create/update/skip with defaults, 207 conflicts, replay, batch owner 409, `23505`, audit keys, undo window and ownership |
| | `tests/rls/uhp-clients.rls.test.ts` | rls | Granted vs ungranted vs anon; provenance trigger; undo function grants; `import_source` check; unique `(batch, row key)` including soft-deleted rows; real undo scenarios |
| | `tests/sql/uhp-child-row-race.sql` | two-session SQL | Notes, activities and attachments vs undo, in both lock orders |
| | `e2e/integration/uhp-contact-import.spec.ts` | real-stack | Check, commit, replay, undo; undo keeps a client another user attached a screenshot to; denied employee |
| PR0 #36 | `tests/api/uhp-read-only-writes.test.ts` | mocked API | All 8 write handlers return 403 for a read-only workspace grant |
| | `e2e/integration/uhp-read-only-writes.spec.ts` | real-stack | Read-only, write-level and admin users, 1440x900 and 390x844 |
| PR2 #38 | `tests/lib/uhp-import-client.test.ts` | unit | Row state machine, choice validity, commit body, result readers, mutation lock, concurrency limiter |
| | `e2e/uhp-import-ui.spec.ts` | ui-mocked (real local login) | Dialog journeys with stubbed import APIs |
| | `e2e/integration/uhp-import-ui.spec.ts` | real-stack | Import button visibility by workspace grant |
| PR4 #42 | `tests/lib/uhp-staging-sweep.test.ts`, `tests/api/uhp-staging-sweep-route.test.ts`, `tests/api/uploads-staging-route.test.ts` | unit / mocked API | Path filter, age, auth, paging, caps, deadlines, cursor, `indeterminate` |
| | `tests/rls/uhp-staging-sweep.rls.test.ts`, `tests/rls/uhp-sweep-cursor.rls.test.ts` | rls (local Storage) | Only this test's UHP object is deleted with `now` + 25 h; an ordinary user cannot write the cursor |
| #50 | `tests/lib/upload-staging.test.ts`, `tests/rls/staged-upload-traversal.rls.test.ts` | unit / local stack | Issued-key format; references outside the caller's issued keys are refused |
| PR3 #55 | `tests/lib/uhp-import-sheet.test.ts`, `tests/api/uhp-client-import-parse-sheet-route.test.ts` | unit / mocked API | Header aliases, first + last name, BOM, invalid UTF-8, zip rejection, 50 vs 51 rows, early stop, one-file rule before Storage, `console.error` never carries cell text or file names |
| | specs extended | ui-mocked, real-stack | Spreadsheet tab states; a real CSV through parse-sheet, check, commit and undo; read-only 403 from parse-sheet; the browser staging request uses `scope: 'uhp'` |
| #61 | `tests/lib/uhp-import-rows.test.ts`, extensions to the client, route and spec files | unit, mocked API, ui-mocked, real-stack | Email states, footer reason, relaxed server rule, a kept email stored as typed and a not-kept one stored as null |

## Edge and failure cases covered

Taken from test names and the PR contracts; each is asserted in at least one file above.

**Commit and undo**
- A replay of the same `batchId` inserts nothing and returns `alreadyImported`.
- A batch started by another user returns 409, admins included.
- Two commits racing past the replay check: the unique index raises `23505`, mapped to 409.
- An update whose target is gone or no longer matches becomes a conflict, not a write.
- A fill-blank update never overwrites a value another user just set.
- Undo after 24 hours: 409. Undo of another user's batch as a non-admin: 404.
- Undo keeps any client with a note, a non-import activity or someone else's screenshot.
- A note, activity or attachment insert queued behind undo's lock fails with `P0002`.
- Direct PostgREST writes to provenance columns by a granted user are refused (`42501`); the undo RPC is not executable by `authenticated` or `anon`.

**Parsing and upload**
- More than one form entry, a second staged field, or a non-CSV name or MIME: 400 before any Storage read.
- An `.xlsx` renamed to `.csv` (zip signature), invalid UTF-8, an empty file, a file over 5 MB.
- No name column; first + last name columns joined; 50 rows accepted, 51 rejected; a file of millions of tiny rows stops early; 5 MB of blank lines.
- A staged key that the server did not issue to the caller.

**Browser**
- Confirm and Undo cannot run at the same time (synchronous lock).
- An edit or re-check never silently changes an explicit choice (PR2 Blocker 3).
- A retry after an uncertain commit says contacts "may have been saved" and still refreshes the tracker.
- Tabs lock only on accepted input; a rejected file leaves them unlocked.
- 429 shows the server's retry time; 5xx extraction failures can be retried.
- Focus stays in the dialog and returns on close; desktop grid has table semantics.

**Sweep**
- Missing secret, wrong secret, missing header, `x-vercel-cron` alone: 401.
- Look-alike paths, deeper paths, unscoped paths, bad timestamps: skipped.
- Capped runs resume from the cursor; a slow folder cannot pin it; timed-out removes count as `indeterminate`.

## Results

### Re-run for this case study (2026-12-10, `984ed816`, no database)

Illustrative (not from the repo):
```
pnpm exec vitest run tests/lib/uhp-import.test.ts tests/lib/uhp-duplicates.test.ts \
  tests/lib/uhp-import-client.test.ts tests/lib/uhp-import-rows.test.ts \
  tests/lib/uhp-import-sheet.test.ts tests/lib/uhp-staging-sweep.test.ts \
  tests/lib/upload-staging.test.ts tests/api/uhp-client-import-route.test.ts \
  tests/api/uhp-client-import-parse-sheet-route.test.ts tests/api/uhp-staging-sweep-route.test.ts \
  tests/api/uploads-staging-route.test.ts tests/api/uhp-read-only-writes.test.ts
```

**12 files, 486 passed, 0 failed, 0 skipped**, 13.5 s.

| File | Tests |
|---|---|
| `tests/lib/uhp-import-client.test.ts` | 109 |
| `tests/api/uhp-client-import-route.test.ts` | 107 |
| `tests/api/uhp-read-only-writes.test.ts` | 55 |
| `tests/lib/uhp-staging-sweep.test.ts` | 51 |
| `tests/api/uhp-client-import-parse-sheet-route.test.ts` | 48 |
| `tests/lib/upload-staging.test.ts` | 36 |
| `tests/lib/uhp-import-sheet.test.ts` | 29 |
| `tests/api/uhp-staging-sweep-route.test.ts` | 23 |
| `tests/lib/uhp-import.test.ts` | 17 |
| `tests/lib/uhp-duplicates.test.ts` | 4 |
| `tests/lib/uhp-import-rows.test.ts` | 4 |
| `tests/api/uploads-staging-route.test.ts` | 3 |

The `extract-contact` cases in `uhp-read-only-writes.test.ts` print `UHP contact extraction failed: ...` to stderr. That is expected: those tests only check that access is not blocked, and the model call is not mocked.

### Reported by the PRs (local Supabase; not re-run)

| PR | Layer | Result |
|---|---|---|
| PR1 #34 | unit + mocked API | 94 passed (round-1 fixes and later) |
| | rls | 46 passed |
| | real-stack `uhp-contact-import` | 3 passed (the first attempt timed out on a cold compile; the warm rerun passed) |
| | two-session SQL | 6 of 6 |
| PR0 #36 | unit (`tests/api/uhp-*`, `tests/lib/uhp-*`) | 222 passed |
| | real-stack `uhp-read-only-writes` | 9 of 9 |
| | rls | 46 passed |
| PR2 #38 | unit | 66 passed |
| | ui-mocked `uhp-import-ui` | 27 passed (final, on `bdba1f90`) |
| | real-stack `uhp-import-ui` / PR1 / PR0 specs | 4 / 3 / 9 passed |
| | manual audit at 1440 and 390 | 93 of 97 checks passed; the 4 failures were 2 issues seen at both widths, fixed before merge |
| PR4 #42 | unit + mocked API | 81 of 81 (4 files) |
| | rls | 49 of 49 (7 files) |
| PR3 #55 | unit + route | 77 passed |
| | ui-mocked (61 tests) | final full run 55 passed, 6 failed, all test-side (the page-guard fixture crashed on multi-element `test.use` arrays); the 13 affected tests passed after a fixture fix |
| | real-stack (3 specs) | 15 passed, 1 failed on a cold `/login` that passed warm (3 of 3); after merging `main`, 5 passed |
| #61 | unit (client lib, rows, import route) | 220 passed |
| | ui-mocked, real-stack | run; the PR body lists the specs but not the counts |

The PR3 fixture fault was fixed at its source in #60 (`fix(e2e): accept multi-element allowedResponses and allowedConsoleErrors in test.use`).

## How to run them

All commands exist in the root `package.json` at `984ed816`. Real-stack, RLS and SQL tests need the **local** stack only; the tooling refuses non-local Supabase URLs.

Illustrative (not from the repo):
```
# unit and mocked API (no database)
pnpm exec vitest run tests/lib/uhp-import.test.ts tests/api/uhp-client-import-route.test.ts

# local stack prerequisites
pnpm supabase:start
pnpm e2e:seed

# rls layer (all RLS files; the UHP ones are uhp-clients, uhp-staging-sweep, uhp-sweep-cursor, staged-upload-traversal)
pnpm test:rls

# real-stack layer
pnpm test:e2e:integration e2e/integration/uhp-contact-import.spec.ts
pnpm test:e2e:integration e2e/integration/uhp-import-ui.spec.ts
pnpm test:e2e:integration e2e/integration/uhp-read-only-writes.spec.ts

# ui-mocked layer; this spec is in e2e/spec-map.json realAuthSpecs, so it needs real local auth
PLAYWRIGHT_MOCK_AUTH=false pnpm exec playwright test e2e/uhp-import-ui.spec.ts

# which specs and layers a change set needs
pnpm e2e:affected

# two-session race test: see the header of tests/sql/uhp-child-row-race.sql for the psql command;
# it needs the local superuser password in PGPASSWORD and refuses to run without it
```

Never use `pnpm db:migrate` or any `--linked` command to set up tests; that targets production.

## Known gaps

- **No test against the real model.** Every browser spec stubs `extract-contact`; the real-stack spec cannot stub, so screenshot extraction is covered by the ui-mocked spec and the existing route only. OCR accuracy on real screenshots was never measured.
- **The `extract-contact` log path is untested for PII.** The parse-sheet route has a `console.error` spy test that no cell text is logged; `extract-contact` has no equivalent, and it logs `error.message` (see `06-results.md`).
- **The commit route is not one transaction,** and partial-failure behaviour (insert succeeds, then an update fails) is covered by mocked API tests, not by a real-stack fault injection.
- **Two simultaneous first commits of the same fresh `batchId` by different users** (mixed-owner batch) has no test; it is an open follow-up.
- **An `UPDATE` of `client_id` onto an archived client** passes the INSERT-only trigger; untested by design (follow-up).
- **CI runs real-stack and `@smoke` only after merge** (on `main` or `dev`), not on PRs (`AGENTS.md`). PR-time evidence is the local runs above.
- **Latency was not measured** for any route in this feature (see `06-results.md`).
- **Cold-compile flakiness:** several real-stack runs failed on the first `/login` and passed warm. The PR0 retro proposed warming `/login` before the first real-stack test; the tracker lists it as Deferred.

## Further reading

- Playwright clock (freezing time in browser tests): https://playwright.dev/docs/clock
- Vitest, mocking dates: https://vitest.dev/guide/mocking.html#dates
- Supabase RLS: https://supabase.com/docs/guides/database/postgres/row-level-security
