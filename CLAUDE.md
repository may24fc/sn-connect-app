# SN Connect Development Guide

Use `AGENTS.md` and Graphify for repository architecture, code relationships, and feature discovery. This file contains only operating constraints that are not reliably inferred from the codebase.

## Product Boundary

SN Connect is a pnpm + Turborepo monorepo for the Control Hub internal portal (`apps/web`, port 3001) and the SN Group public website (`apps/www`, port 3000). Shared packages are in `packages/`; Supabase provides PostgreSQL, RLS, Storage, and pgvector.

## Engineering Rules

- TypeScript is strict. Do not use `any`; use `unknown` with type guards.
- Prefer Server Components. Add `'use client'` only for browser APIs, hooks, or event handlers.
- Validate every API input with Zod. Resolve authenticated users through the domain `_lib.ts` helper and use the RLS-scoped Supabase client by default.
- RLS is the security boundary. Use `createSupabaseAdminClient` only with an explicit server-side role or access-grant check.
- Audit sensitive operations. Never log PII, payroll, bank, medical, or credential data.
- Migrations are append-only. Add a timestamped migration; never edit an applied migration.
- Use existing query keys, API error helpers, and UI primitives. Internal navigation uses `Link` or `router.push`, never `<a href>` or `window.location`.

## Environment Safety

- Use local Supabase for development and migration validation: `pnpm db:migrate:local`.
- `pnpm db:migrate` runs `supabase db push` against the linked remote project, which is production. Never use it for local work; run it only when the user explicitly approves a production migration. Check `supabase migration list --local` and `--linked` before any migration command.
- Target production only when explicitly requested. Do not use staging unless explicitly asked to resume staging work.
- Backfill scripts are dry-run by default. Never run an `:apply` command against production without explicit approval.
- Before changing client mutation or cache behavior, read `docs/apps/web/architecture/optimistic-ui.md` and classify the mutation as optimistic or server-confirmed.

## UI Verification With Playwright

Every UI change must be audited and verified in a real browser with Playwright before it is reported as done. Type-checks and unit tests do not count. Full procedure: "UI Verification With Playwright" in `AGENTS.md`.

- Agents may spawn a local dev server to run Playwright (`pnpm dev:web` :3001, `pnpm dev:web:e2e` :3002 with mock auth, `pnpm dev` :3000). Local Supabase only. Reuse a server already on the port, and stop any server you started.
- `pnpm dev:web:e2e` deletes `apps/web/.next` on start; do not run it while another web dev server is using that directory.
- Audit the changed route per affected role: no console errors or failed requests, the changed interaction end to end (including empty, loading, and error states), desktop and mobile viewports, and screenshots you actually look at.
- Add or update a spec in `e2e/` when a critical user flow changes. Import `test` from `e2e/fixtures`; run focused specs with `pnpm exec playwright test e2e/<spec>.spec.ts`. `pnpm e2e:affected` lists the specs and layers for the current change set.
- Mock-auth specs (`ui-mocked`) prove UI behavior only; the server has no session and APIs are stubbed. API, auth, migration, or RLS changes also need `pnpm test:e2e:integration` (`real-stack`) or `pnpm test:rls` coverage of the changed path, including the denied role. Run `pnpm e2e:seed` against local Supabase first.
- If browser verification is impossible, state why and the command to run later. Do not mark the task `Done`. A skipped test is not a pass.
- Record routes, roles, viewports, the spec or command used, the validation layer, and pass/fail/skip counts in the feature's `task-tracker.md`.

## Feature Task Tracking

For every feature that is implemented, investigated, or deferred, maintain `docs/features/<feature-slug>/task-tracker.md`.

- Read the tracker before continuing a feature, and update it before ending the session.
- Each task is exactly one of `Done`, `In Progress`, `Deferred`, `Skipped`, or `Blocked`.
- `Done` entries include date, changed paths, and validation. Deferred, skipped, and blocked entries include the reason and resume condition.
- Add a dated session-history entry with decisions, validation, remaining work, and known risks.
- Trackers record factual handoff state; they do not replace `CHANGELOG.md`, ADRs, or implementation documentation.

## Feature Optimization Records

For feature-level optimization work, maintain `docs/features/<feature-slug>/optimization.md` alongside the task tracker.

- Use it for audited, planned, implemented, and deferred improvements to performance, latency, reliability, complexity, bundle size, database cost, or user-flow friction.
- Read it before resuming optimization work; update it before ending the session.
- Each entry records status, evidence/problem, solution or plan, relevant code/test paths, validation, and a resume condition when deferred.
- Include a linked code map and a dated change log. Use concise Mermaid diagrams for multi-stage, cross-layer, or security/performance tradeoff flows when they improve Markdown preview comprehension.
- Keep `optimization.md` and `task-tracker.md` linked and factually consistent; the tracker remains the authoritative task-status handoff.

## Latency Measurement

Any fix that can affect latency must be measured; these numbers are required evidence. Follow `.github/skills/measure-latency/SKILL.md` and `docs/guides/latency-measurement.md`.

- Capture `pnpm performance:latency --label before` before editing, rerun with `--label after`, and use `--compare` for the delta.
- Record p50/p95 before/after/delta with date, commit, environment, role, and sample count in `optimization.md`; summarize the headline delta in the tracker.
- Use `apps/web/src/lib/observability/timing.ts` for phase timing. Never log PII or record IDs.
- Never claim "faster" without numbers. If measurement is impossible, record the reason and the resume command; do not mark the task `Done`.

## Essential Commands

```bash
pnpm dev              # public website, :3000
pnpm dev:web          # Control Hub, :3001
pnpm dev:all          # both apps
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e:local    # mock-auth UI specs (alias of the default config)
pnpm test:e2e:smoke    # @smoke UI specs, as run in CI
pnpm test:e2e:integration  # real-stack specs against local Supabase
pnpm test:rls          # RLS tests against local Supabase
pnpm e2e:seed          # local-only sample accounts for real-stack and RLS tests
pnpm e2e:affected      # specs and layers for the current change set
pnpm supabase:start
pnpm supabase:status
pnpm db:migrate:local  # local stack only
pnpm db:generate       # types from the local stack
pnpm db:migrate        # PRODUCTION push via linked project; explicit approval only
```

## Known Risks

- Portal API routes have no global rate limiting; only costly routes (AI, document extraction, invitations, exports, bulk imports, outbound messages, upload staging) and a few route-specific cases are limited (see `docs/apps/web/api/README.md#rate-limiting`).
- Test coverage is sparse relative to the product surface.
- The Capacitor mobile app is a skeleton.
- `JWT_SECRET` remains in the config schema although runtime auth uses Supabase Auth.
- `supabase/functions/transcribe-recording/index.ts` uses the legacy Anthropic `max_tokens_to_sample` parameter; the Messages API requires `max_tokens`.
