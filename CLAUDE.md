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
- `pnpm db:migrate` runs `supabase db push` against the linked remote project, which is production. Never use it for local work or validation. Check `supabase migration list --local` and `--linked` before any migration command.
- Production migrations for a user-requested feature intended for release need no separate approval once the release gates in `AGENTS.md` "Supabase Environments" pass: migrations applied and tested locally, then `supabase db push --linked --dry-run` lists only this feature's migrations. If the dry run lists anything else, stop and report it.
- Otherwise target production only when explicitly requested. Do not use staging unless explicitly asked to resume staging work.
- Backfill scripts are dry-run by default. Never run an `:apply` command against production without explicit approval.
- Before changing client mutation or cache behavior, read `docs/apps/web/architecture/optimistic-ui.md` and classify the mutation as optimistic or server-confirmed.
- Playwright builds into its own `apps/web/.next-playwright*` dist dirs and no longer deletes the `.next` used by `pnpm dev:web`. Specs in `e2e/spec-map.json` `realAuthSpecs` need `PLAYWRIGHT_MOCK_AUTH=false`.
- Local Playwright runs queue for a machine-wide lane (`PLAYWRIGHT_MAX_LANES`, default 1) and use per-worktree ports; a wait is not a failure. See `AGENTS.md` "Running and reporting".

## Process Rules (single source: `AGENTS.md`)

Scale process to the change. These `AGENTS.md` sections are authoritative; do not apply them more strictly than written:

- Validation depth: "Proportional Validation".
- Browser checks, validation layers (`ui-mocked`, `real-stack`, `rls`), and spec conventions: "UI Verification With Playwright".
- `docs/features/<slug>/task-tracker.md`: "Feature Task Tracking" (substantive feature work only).
- `docs/features/<slug>/optimization.md`: "Feature Optimization Records".
- Latency numbers: "Latency Measurement" (when latency is the goal or a speed claim is made).
- Before UI changes: "Existing UI Components" (`.github/skills/reuse-existing-ui/SKILL.md`).

## Feature Kickoff

- For feature-sized work, follow `.github/skills/feature-kickoff/SKILL.md`.

## Essential Commands

```bash
pnpm dev              # public website, :3000
pnpm dev:web          # Control Hub, :3001
pnpm dev:all          # both apps
pnpm lint
pnpm typecheck
pnpm test
pnpm test:affected     # unit tests related to the change set (full run on config/lockfile changes)
pnpm test:e2e:local    # mock-auth UI specs (alias of the default config)
pnpm test:e2e:smoke    # @smoke UI specs, as run in CI
pnpm test:e2e:integration  # real-stack specs against local Supabase
pnpm test:rls          # RLS tests against local Supabase
pnpm e2e:seed          # local-only sample accounts for real-stack and RLS tests
pnpm e2e:affected      # specs and layers for the current change set
pnpm supabase:start
pnpm supabase:start:lean  # local stack without services no test uses (default for tests)
pnpm supabase:status
pnpm dev:cleanup       # list this repo's dev/test servers; prints a stop command per likely orphan
pnpm db:migrate:local  # local stack only
pnpm db:generate       # types from the local stack
pnpm db:migrate        # PRODUCTION push via linked project; release step only, after gates pass
```

## Known Risks

- Portal API routes have no global rate limiting; only costly routes (AI, document extraction, invitations, exports, bulk imports, outbound messages, upload staging) and a few route-specific cases are limited (see `docs/apps/web/api/README.md#rate-limiting`).
- Test coverage is sparse relative to the product surface.
- The Capacitor mobile app is a skeleton.
- `JWT_SECRET` remains in the config schema although runtime auth uses Supabase Auth.
- `supabase/functions/transcribe-recording/index.ts` uses the legacy Anthropic `max_tokens_to_sample` parameter; the Messages API requires `max_tokens`.
