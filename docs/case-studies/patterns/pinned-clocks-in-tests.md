# Pinned clocks and injected time in tests

Never let a test depend on today's date: freeze the browser clock, inject `now` into code under test, or use fake timers.

## What it is

Code that reads the real clock (`Date.now()`, `new Date()`) gives different results on different days. Tests of that code pass today and fail next month, or can only check a time rule by waiting. Three techniques remove the dependency:

- **Freeze the page clock** in browser tests, so calendars and relative dates render the same every run.
- **Inject time.** Code takes `now` (or a `clock` function) as an option that defaults to the real clock, and tests pass a fixed value.
- **Fake timers** in the unit test runner, which replace the global clock for one test.

With time under control, a window rule ("older than 24 hours", "within 24 hours") can be tested exactly at its boundaries, on both sides.

## Why it matters

Date-dependent tests fail for reasons unrelated to the change under review, which teaches the team to ignore red builds. Time-window rules that cannot be tested at their boundary ship with off-by-one errors. And some behavior (a cleanup job that deletes only old objects) cannot be tested against a real database at all unless the job's idea of "now" can be moved forward.

## When not to use it

Tests whose purpose is to check a real time source, for example a clock-skew monitor.

## How we apply it in this codebase

- Playwright: use the shared `fixedNow` option from `e2e/fixtures/index.ts`, for example `test.use({ fixedNow: '2026-10-15T04:00:00.000Z' })`. It freezes only the browser; the Next.js server and Supabase keep real time, so server-side windows need data set relative to the real time.
- Server code with a time rule takes `now` (and, for jobs with deadlines, a `clock`) as an option, defaulting to the real clock; see the staging sweep in `apps/web/src/lib/storage/uhp-staging-sweep.ts`.
- Unit tests use Vitest fake timers (`vi.useFakeTimers()` with `vi.setSystemTime()`) when injection is not practical.
- In database-backed tests, set timestamps relative to the current time (for example `created_at` 23 and 25 hours ago) and test both sides of the boundary.
- `.github/agents/maintainer.md` covers optional scheduled checks of date-sensitive specs; prefer fixing the spec with a pinned clock over re-baselining it.

## Seen in

- [UHP outreach contact import, pattern 14](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#14-pinned-clocks-and-injected-time-in-tests): the sweep takes `now`, `deadline` and `clock`; undo-window tests check both sides of 24 hours; `fixedNow` was added after a calendar spec broke when the month changed.

## References

- Playwright, clock: https://playwright.dev/docs/clock
- Vitest, mocking dates: https://vitest.dev/guide/mocking.html#dates
