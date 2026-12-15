## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- Run graphify update . only after substantial repository changes, not after small instruction-only edits.
- Skip graphify updates for AGENTS.md-only edits, prompt text tweaks, and other metadata/doc touchups that do not materially change architecture or code relationships.
- Trigger graphify update . when either of these is true:
	- 5 or more source files changed across apps/, packages/, supabase/, scripts/, or n8n/workflows/.
	- Any structural change such as new/removed modules, route handlers, database migrations, workflow definitions, or cross-cutting architecture docs that affect system relationships.

## Supabase Environments

For now, treat **local** and **production** as the only active Supabase targets.

- Use the local Supabase stack for development, migration validation, and manual testing.
- For a user-requested feature intended for release, apply production migrations and deploy without asking for a separate production approval once the required local tests, build or preview checks, migration validation, and production configuration checks pass, and `supabase db push --linked --dry-run` lists only the feature's own migrations. If a gate fails or required access is unavailable, fix it or report the specific blocker; do not claim the release is live.
- Do not target, switch to, deploy to, or validate against staging unless the user explicitly asks to resume staging work.
- Before any database-changing command, state the target environment and use an explicit local or production command/path rather than relying on an implicit linked project.

## Worktrees and Feature Kickoff

- For feature-sized work, follow `.github/skills/feature-kickoff/SKILL.md` to size the work and pick the agent split.
- Agent team roles (planner, implementer, verifier, code-reviewer, security-reviewer, releaser, maintainer), the pipeline, and the Paseo profile settings are in `.github/agents/README.md`.
- Paseo runs `paseo.json` `worktree.setup` once in each new worktree: `pnpm install`, then `node scripts/worktree/setup-env.mjs`, which copies `.env.local.localdev` from the source checkout to `.env.local` (root, `apps/web`, and `apps/www` if present) only when missing, and refuses non-local Supabase URLs.
- Paseo reads `paseo.json` from the base branch, so changes take effect for worktrees created after they merge to `main`. To rerun manually, set `PASEO_SOURCE_CHECKOUT_PATH` to the main checkout and run the script from the worktree root.

## Cross-Cutting Frontend Rollouts

- Before adding or changing client mutation/cache behavior, read `docs/apps/web/architecture/optimistic-ui.md`.
- Classify every user-initiated mutation as optimistic or server-confirmed using that document. Keep its implementation-status table current whenever a rollout area changes.

## Proportional Validation

Keep post-change validation proportional to the risk and scope of the change. Prefer the smallest focused check that can catch a likely regression, and do not run the full repository test suite or build by default.

- For instruction-only, documentation-only, comment-only, or other non-runtime edits, review the diff and check links or formatting when relevant. Do not run code tests, builds, Playwright, latency measurements, graph updates, or create a feature tracker solely for those edits.
- For a small localized code change, run the nearest relevant test, lint/type check, or package-scoped command. One focused validation is normally enough when the change does not cross a contract or application boundary.
- To pick the tests for a change set, use `pnpm test:affected` for unit tests (`vitest related` on files changed against `origin/main` plus uncommitted files; it also runs tests that read changed files from disk or run them as subprocesses, from a map in `scripts/test/affected-unit.mjs` plus tests that name the changed path, so add new file-reading tests to that map; it runs the full suite when Vitest config, test setup, a `package.json`, the lockfile, or a `tsconfig` changed; `--dry-run` prints the plan) and `pnpm e2e:affected` for Playwright specs and layers.
- Add broader checks only when the change affects shared packages, public types or APIs, authentication/authorization, database behavior, build configuration, multiple applications, or a critical user flow, or when the focused check reveals a wider issue.
- Do not run multiple checks that provide substantially duplicate coverage. Do not add tests for a trivial change unless the behavior is regression-prone or the user asks for them.
- Report exactly what was validated and any meaningful check that was intentionally skipped. Do not describe an unvalidated change as fully verified.

## Feature Task Tracking

For substantive feature work that spans multiple tasks or sessions, implements a product capability, or leaves meaningful follow-up work, create or update its durable tracker at `docs/features/<feature-slug>/task-tracker.md` before ending the session.

Do not create or update a feature tracker for quick fixes, small localized refactors, routine maintenance, instruction/prompt changes, documentation-only work, or read-only questions unless the work belongs to an already tracked feature and materially changes its status.

- Treat a feature as a coherent product or technical area, such as `pa-task-tracker` or `marketing-reporting`; reuse its existing tracker instead of creating a second one.
- Record every task with exactly one status: `Done`, `In Progress`, `Deferred`, `Skipped`, or `Blocked`.
- For `Deferred`, `Skipped`, and `Blocked` tasks, record the reason, relevant evidence or dependency, and the next condition that would allow work to resume.
- For completed work, record the date, changed paths, and validation performed. Do not claim a task is done until its focused validation has passed.
- Add a dated session-history entry summarizing decisions, remaining work, and known risks. Keep the tracker factual and update it as implementation changes.
- At the beginning of a later session about that feature, read its tracker before planning or editing so completed and deferred work is not rediscovered or duplicated.

Use this structure:

```markdown
# <Feature Name> Task Tracker

## Current Status

## Tasks

### Done
- [x] Task - date; changed paths; validation

### In Progress
- [ ] Task - current state and next action

### Deferred
- [ ] Task - reason; resume condition

### Skipped
- [ ] Task - reason; reconsider when

### Blocked
- [ ] Task - blocker; owner or dependency

## Session History
- YYYY-MM-DD: decision, completed work, validation, and remaining risk
```

## Feature Optimization Records

Create or update `docs/features/<feature-slug>/optimization.md` when the task explicitly audits or optimizes performance, perceived latency, reliability, complexity, bundle size, database cost, or user-flow friction, or when a substantive feature effort makes a material tradeoff in one of those areas. Routine implementation and cleanup do not require an optimization record.

- Reuse the feature's existing optimization record; do not create separate optimization documents for the same feature.
- Read the record before continuing optimization work and update it before ending the session.
- Record both implemented and non-implemented work. Each entry must state its status (`Implemented`, `Planned`, `Audited`, or `Deferred`), the problem/evidence, the proposed or delivered solution, relevant code paths, and validation or a resume condition.
- Maintain a **Relevant Code Map** with Markdown links to the source files and tests affected by each optimization area.
- Include a concise **Visual Guide** using Mermaid whenever a flow spans three or more stages, crosses application layers, or involves a material security/performance tradeoff. Do not add decorative visuals for one-step changes.
- Keep a dated change log so readers can distinguish what was measured, reviewed, implemented, and still pending.
- Link the optimization record from the feature's `task-tracker.md`, and keep the tracker and optimization record factually consistent.

## Latency Measurement

Measured numbers are required when the task's goal is to improve latency, load time, API response time, auth/session overhead, or query cost, or when reporting that a change made one of those metrics faster. Routine changes that may have only incidental performance effects do not require latency measurement. For measured work, use the `measure-latency` skill (`.github/skills/measure-latency/SKILL.md`) and [docs/guides/latency-measurement.md](docs/guides/latency-measurement.md).

- Capture a baseline with `pnpm performance:latency --label before` **before** editing code, then rerun the identical command with `--label after` and use `--compare` for the delta table.
- Record p50/p95 before, after, and delta, plus date, commit, environment, user role, and sample count in the feature's `optimization.md` `Measurements` section. Summarize the headline delta in the task tracker.
- Instrument narrower phases with `apps/web/src/lib/observability/timing.ts` (`recordTiming`, `appendServerTiming`) when totals are not specific enough. Never log PII or record IDs.
- Do not describe a change as faster without numbers. If measurement is impossible, record why and the exact command to run later; the task stays `Deferred` or `Blocked`, not `Done`.
- Measure against local services only, unless the user explicitly requests production measurement.

## Production Verification

When asked whether a change is live or works in production, use the `verify-production` skill (`.github/skills/verify-production/SKILL.md`) and `pnpm verify:prod`. Checks must be harmless and read-only. `deploy`, `live <sha>`, and unauthenticated `probe` checks are always allowed. Database reads (`count`/`select`) require explicit user approval in the session. Never write to production to verify a change. Report each claim as verified in production, deployed but verified locally, or unverified.

## Existing UI Components

Before any UI change, read the `reuse-existing-ui` skill (`.github/skills/reuse-existing-ui/SKILL.md`). Inspect `packages/ui/src/index.ts`, relevant shared components, and comparable screens. Reuse existing controls and patterns where they fit instead of rebuilding them with raw HTML and ad hoc classes. Apply this to new screens and edits of existing screens.

## UI/UX Reference Review

For a UI/UX audit, plan, or material redesign of a user-facing screen or workflow, read and use `.github/skills/ui-ux-reference-review/SKILL.md`. Small copy, spacing, color, or localized component changes do not require the reference review. Ground recommendations in the current app and verified, relevant product references; keep review-only requests read-only. This complements, and does not replace, the Playwright verification rules below.

## UI Verification With Playwright

Every UI change under `apps/web` or `apps/www` that alters rendered output or client interaction must receive focused browser verification with Playwright before it is reported as done. Match the depth of verification to the change:

- For copy, styling, or a small localized visual change, load the affected route at the most relevant viewport and role, inspect the changed state, check for new console errors, and take one screenshot. A full state matrix is not required.
- For an interaction or responsive-layout change, exercise the affected interaction and verify the relevant desktop and mobile states. Test empty, loading, error, long-content, dark-mode, and additional-role variants only when the change can reasonably affect them.
- For a critical or cross-cutting user flow, perform the broader audit below and add or update an `e2e/` Playwright spec when durable regression coverage is warranted.

Type-checks and unit tests do not replace browser verification, but avoid duplicating unrelated browser coverage.

### Validation layers

Every browser check proves one of two different things. Label each one in trackers and PRs.

| Layer | Command | Proves | Does not prove |
| --- | --- | --- | --- |
| `ui-mocked` | `pnpm exec playwright test <spec>` / `pnpm test:e2e:smoke` (worktree's mock port, mock auth) | Rendering, client interaction, responsive layout against stubbed `page.route` responses | API handlers, Zod validation, auth, database, RLS, audit logging |
| `real-stack` | `pnpm test:e2e:integration` (worktree's integration port, real Supabase Auth, local Supabase) | The full request path: middleware, route handler, database, RLS | Production configuration or data |
| `rls` | `pnpm test:rls` | Table policies for real user sessions through PostgREST | UI behavior |

- Mock auth is client-side only: the server has no session, so unstubbed `/api/` calls return 401. A passing `ui-mocked` spec is UI-only evidence.
- A change to an API route, auth, middleware, a migration, or an RLS policy is not `Done` on `ui-mocked` evidence alone. It needs a passing `real-stack` spec or `rls` test that exercises the changed path, including the denied case for the wrong role.
- Every new or changed policy needs an `rls` test that a wrong role is denied. Real-stack specs live in `e2e/integration/` and must not stub APIs.
- Run `pnpm e2e:affected` to list the specs and layers for the current change set; extend `e2e/spec-map.json` when it reports uncovered files.
- Prerequisites for `real-stack` and `rls`: `pnpm supabase:start:lean` (skips Studio, postgres-meta, imgproxy, analytics, vector and the edge runtime, which no test uses; `pnpm supabase:start` still starts the full stack), then `pnpm e2e:seed` (local-only sample accounts; the tooling refuses non-local Supabase URLs).

### Spec conventions

- Import `test`/`expect` from `e2e/fixtures` (`./fixtures` or `../fixtures`). Use `loginAs(role)`, `capture(name)`, and `expectNoA11yViolations(page)`. The fixture's page guard fails on page errors, console errors, failed requests, and 5xx responses; opt out narrowly with `test.use({ allowedConsoleErrors, allowedResponses })` and a comment.
- No `waitForTimeout`, `.only`, or assertion-free specs. `pnpm e2e:hygiene` enforces this in CI; legacy specs listed in `e2e/hygiene-baseline.json` are exempt until migrated, and new files may never be added to it.
- Tag a spec `@smoke` (`test(title, { tag: '@smoke' }, ...)`) only when it is stable and covers a critical flow; CI runs `@smoke` with the real-stack specs only on push to `main` or `dev` and on manual `workflow_dispatch`, not on PRs. PR-time evidence is your local Playwright run and the Vercel preview; CI's `E2E and RLS` job is a post-merge safety net.
- A skipped test is not a pass. Report skipped counts and never mark a task `Done` from a run where the relevant test skipped.

### Running and reporting

- Agents may start a local dev server when that is the most direct way to run Playwright. Do not target production or staging; use local Supabase.
  - Control Hub: `pnpm dev:web` (port 3001) or `pnpm dev:web:e2e` (the worktree's mock port, mock auth enabled). Public site: `pnpm dev` (port 3000). The Playwright configs start their own servers, each with its own persistent dist dir: mock (`.next-playwright`), real auth via `PLAYWRIGHT_MOCK_AUTH=false` (`.next-playwright-real`), real-stack (`.next-playwright-integration`).
  - Ports are per worktree: a hash of the worktree path picks three consecutive ports in 3200–3997 (mock, real-stack, real auth), and a local run never reuses a server already on its port: an occupied port fails with a message naming the port and its override. The start script prints the port; `PLAYWRIGHT_WEB_PORT` / `PLAYWRIGHT_INTEGRATION_PORT` override it, and `PLAYWRIGHT_REUSE_SERVER=1` reuses a server you started yourself in this worktree (not for the real-stack config: its `webServer.command` is the launcher `scripts/e2e/start-integration-web.mjs`, which always starts its own server, refuses to start unless the Supabase URL is a plain loopback http(s) URL, and hands Next the local URL and keys from `scripts/e2e/local-supabase-env.mjs` as process env, which outranks every `.env*` file; the keys never enter the Playwright config). CI keeps 3002/3003/3004. The Playwright server stays on webpack: `next dev --turbopack` was tried and fails to resolve a pnpm transitive dependency in this monorepo (see `docs/features/local-test-speed/optimization.md`).
  - **Lane cap:** at most `PLAYWRIGHT_MAX_LANES` (default 1) local Playwright runs execute at once across all worktrees. A lane is a TCP port (from 47321; `PLAYWRIGHT_LANE_PORT_BASE` moves the range, which must not cover a server port) that the Playwright runner itself listens on, so the OS frees it the moment the run ends or dies. A run that finds no free lane waits and prints who holds it (pid, worktree, port). Do not bypass the queue with `PLAYWRIGHT_MAX_LANES=0` unless the user asks. A wait is not a failure: run long Playwright commands in the background and let them queue.
  - **Cleanup:** `pnpm dev:cleanup` lists the dev and test servers of this repo and its worktrees (pid, kind, worktree, port, age, memory) and the lane holders. It is list-only: nothing in this repo stops processes automatically. A likely orphan is a process whose own command line names the worktree and either the worktree is gone or its own port is one of that worktree's Playwright ports, with no lane and no runner there, older than `--older-than` minutes (default 60); ports 3000/3001 never count. For each one it prints the exact `taskkill /PID <pid> /F` (or `kill <pid>`) command. Check the pid is still that process before running it, and only stop servers you or your own aborted run started. Run it before a Playwright run when memory is low, and after a run you had to abort.
  - These dist dirs are reused between runs and cleared only when the auth mode or a `NEXT_PUBLIC_*` value changes. They never touch the `.next` used by `pnpm dev:web`, so Playwright can run alongside it.
  - Specs listed in `e2e/spec-map.json` `realAuthSpecs` sign in with seeded local accounts and need `PLAYWRIGHT_MOCK_AUTH=false`; `pnpm e2e:affected` prints the right command. Use `test.use({ fixedNow })` from `e2e/fixtures` for date-dependent specs.
  - Stop any server you started before ending the session.
- Drive the changed screen with the Playwright tool or MCP available in the session, or with a focused spec under `e2e/` (for example `pnpm exec playwright test e2e/<spec>.spec.ts`). Do not run all E2E specs when one route or focused spec covers the change. Existing audit specs: `e2e/web-ui-audit.spec.ts`, `e2e/www-ui-audit.spec.ts`, `e2e/ui-consistency-agent/`.
- For critical or cross-cutting flows, audit beyond a smoke test:
  - Load the changed route as each affected role and confirm there are no console errors or failed network requests.
  - Exercise the changed interaction end to end, including empty, loading, error, and long-content states.
  - Check desktop (about 1440px) and mobile (about 390px) viewports for overflow, clipping, and overlap, and check dark mode if the screen supports it.
  - Take screenshots of the changed states and look at them before concluding. Save them under the Playwright output or scratch directory, not in tracked source folders.
- When a change adds or materially alters a critical user flow, add or update a Playwright spec in `e2e/` instead of relying on a one-off manual run.
- If a change cannot be verified in the browser (missing credentials, a blocked local stack, an unavailable route), say so explicitly, state the reason and the exact command to run later, and do not mark the task `Done`.
- When the work requires a feature tracker, record the verification there: routes and roles checked, viewports, the spec or command used, the validation layer (`ui-mocked`, `real-stack`, or `rls`), and the pass/fail/skip counts. Strategy and the production-like environment plan: [docs/guides/e2e-validation.md](docs/guides/e2e-validation.md).
