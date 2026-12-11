# E2E Validation Strategy

How SN Connect proves that a change works, from a developer machine to production. Agent rules live in [AGENTS.md](../../AGENTS.md) ("UI Verification With Playwright"); status and history live in the [task tracker](../features/e2e-validation/task-tracker.md).

## Validation layers

| Layer | Command | Runs against | Proves | Does not prove |
| --- | --- | --- | --- | --- |
| Unit / route | `pnpm exec vitest run` | Mocked Supabase client | Pure logic, route branching | Real queries, RLS |
| `rls` | `pnpm test:rls` | Local Supabase, real user sessions via PostgREST | Table policies allow the right role and deny the wrong one | UI |
| `ui-mocked` | `pnpm exec playwright test <spec>`, `pnpm test:e2e:smoke` | `next dev` on the worktree's mock port (3002 in CI) with client-only mock auth; APIs stubbed with `page.route` | Rendering, interaction, responsive layout | Anything server-side |
| `real-stack` | `pnpm test:e2e:integration` | `next dev` on the worktree's integration port (3003 in CI) with real Supabase Auth against local Supabase | Middleware, route handlers, validation, database, RLS through the browser | Production config, deployed data |
| Production read-only | `pnpm verify:prod` ([skill](../../.github/skills/verify-production/SKILL.md)) | Live production, GET/HEAD only | The commit is live; routes are deployed; migrations applied | Authenticated behavior |

```mermaid
flowchart LR
  A[Change] --> B[pnpm e2e:affected]
  B --> C[ui-mocked specs]
  B --> D[real-stack specs]
  B --> E[rls tests]
  C & D & E --> P[PR: Vercel preview + CI quality/unit/packages]
  P --> G[Merge to main]
  G --> F[CI: build + E2E and RLS on a fresh local Supabase, post-merge]
  G --> H[Deploy]
  H --> I[verify:prod read-only]
```

### Setup

```powershell
pnpm supabase:start:lean   # local stack without Studio/analytics/imgproxy (ports 55321/55322)
pnpm e2e:seed              # employee/associate/admin/super-admin @example.com, password "password"
pnpm test:rls
pnpm test:e2e:integration
pnpm test:e2e:smoke
```

`pnpm e2e:seed`, `pnpm test:rls`, and the real-stack global setup resolve Supabase from the shell or `apps/web/.env.local`, and refuse any non-loopback URL ([local-supabase-env.mjs](../../scripts/e2e/local-supabase-env.mjs)). Known-password accounts can therefore never be created in production or staging by this tooling.

### Writing specs

- Import from [e2e/fixtures](../../e2e/fixtures/index.ts): `loginAs(role)`, `capture(name)`, `expectNoA11yViolations(page)`, and an automatic page guard that fails on page errors, console errors, failed requests, and 5xx responses. In `real-stack` mode a 401 from `/api/` fails too. Each result is annotated with its `validation-layer`; `ui-mocked` results also list the unstubbed API calls they made.
- Real-stack specs go in [e2e/integration](../../e2e/integration/) and never stub APIs. Cover the allowed role and the denied role.
- RLS tests go in [tests/rls](../../tests/rls/). Use `serviceClient()` only to arrange or restore data, never to assert access.
- [Reference spec](../../e2e/marketing-report-platform-presets.spec.ts) (`ui-mocked`, `@smoke`) and [reference real-stack spec](../../e2e/integration/auth-boundary.spec.ts).
- `pnpm e2e:hygiene` enforces conventions; [hygiene-baseline.json](../../e2e/hygiene-baseline.json) lists legacy specs that are exempt until migrated.
- `pnpm e2e:affected` maps the change set to specs and layers using [spec-map.json](../../e2e/spec-map.json) plus route matching.

### CI

[ci.yml](../../.github/workflows/ci.yml) runs on pushes and PRs to `main` and `dev`, and on manual dispatch. On PRs it runs only quality, unit tests, package builds, and the security audit (a few minutes). `Build Web App` and `E2E and RLS` run only on pushes (after merge) and manual dispatch, as a non-blocking safety net: the web build is covered on PRs by the Vercel preview checks, and browser evidence comes from the local Playwright runs this guide requires. The `E2E and RLS` job starts a fresh local Supabase (every migration applied to an empty database), seeds the sample accounts, then runs `test:rls`, `test:e2e:smoke`, and `test:e2e:integration`. `CI Success` gates on quality (Biome on new files, a non-blocking Biome report on modified files because of the pre-existing backlog, spec hygiene, typecheck), the web build, and that job; on PRs the two skipped jobs count as passing. Unit tests are reported and become gating when `UNIT_TESTS_REQUIRED` is set to `'true'`.

CI reports results but does not block merges or direct pushes (team decision, 2026-12-02). To enforce it later, a repository admin adds `CI Success` as a required status check for `main` (Settings → Branches); this also blocks direct pushes to `main` unless admins bypass.

## Plan: testing that changes work in a production-like environment

### Recommendation

Do not run end-to-end flows that write data against production. Production holds real employee, payroll, and identity data. Any test that signs in as a person or creates records risks corrupting it, triggering Telegram, email, or Inngest side effects, and polluting audit logs and headcounts. Instead:

1. **Prove production behavior in a production-like environment** ("preprod") that has the same build, the same migrations, and real auth, but only synthetic data and sandboxed integrations. Run the full real-stack suite there before each production release.
2. **In production itself, run only a tiny read-only synthetic smoke check** after each deploy, using a dedicated `account_kind = 'test'` account, with a hard block on every write.

### Tiers

| Tier | Environment | Data | What it catches that local cannot | Writes | Status |
| --- | --- | --- | --- | --- | --- |
| A | Local production build: `next build` + `next start` against fresh local Supabase | Seeded sample accounts | Build-only failures, minification, `NODE_ENV === 'production'` branches (mock auth disabled), Edge middleware runtime | Local only | Planned |
| B | **Preprod**: Vercel deployment with preprod env + a separate Supabase project | Synthetic only, reset on demand | Real hosting (Vercel functions and Edge regions, cookies and domains), production-mode config, migrations applied by the real pipeline, cron/Inngest wiring, network latency | Yes, synthetic | Planned (needs decisions below) |
| C | Production, post-deploy | Dedicated `test` account only | The deployed commit is live and the critical read paths work for a real session | **Never** | Planned |
| — | Production read-only checks (`pnpm verify:prod`) | None | Live commit, route presence, migration status | Never | Exists |

```mermaid
flowchart TD
  PR[PR] -->|local runs + Vercel preview| M[Merge to main]
  M -->|CI post-merge: fresh local Supabase| L[rls + ui-mocked smoke + real-stack]
  M --> PP[Deploy to preprod: same commit, preprod env]
  PP --> MIG[Migrations applied to preprod project by supabase-migrations-deploy]
  MIG --> FULL[Full real-stack suite + rls against preprod]
  FULL -->|green| PROD[Promote the same build to production]
  PROD --> SMOKE[Tier C read-only synthetic smoke + verify:prod live sha]
  FULL -->|red| STOP[Block promotion]
```

### Tier B design: preprod that acts like production

- **Supabase project.** Use a separate project, not a branch of production. The repository already has a second environment path: [supabase-migrations-deploy.yml](../../.github/workflows/supabase-migrations-deploy.yml) selects the `staging` GitHub environment for `dev` pushes, and `pnpm env:use-staging` exists. Reviving that project as preprod means migrations reach it through the same workflow as production. Supabase Branching (per-PR ephemeral databases) is a later option; [seed.sql](../../supabase/seed.sql) is already kept safe for branches.
- **Data.** Synthetic only. Seed the sample accounts (a preprod variant of `pnpm e2e:seed` that allows exactly one allowlisted preprod project ref) plus fixture datasets. Follow the [SFO pricing fixture](../../apps/web/src/lib/sfo-xero-pricing/fixture-source.ts) pattern: a fixture tenant ID, a visible "Sample data" label, and a refusal to overwrite live sources. Never copy production data into preprod; if realistic volume is needed, generate it.
- **Accounts.** Mark preprod test accounts `account_kind = 'test'` so workforce views exclude them, as `latency-bench@example.com` does in production.
- **Integrations in sandbox mode.** Resend test API key, a dedicated Telegram test bot and chat, Xero fixture source, a separate Inngest environment, and AI keys with a low spend cap. Preprod env vars must never contain production keys.
- **Deployment.** Point a Vercel environment at the preprod Supabase project: either Preview deployments of a `preprod` branch or a custom environment. The test runner reads `PLAYWRIGHT_BASE_URL` and preprod credentials from GitHub environment secrets.
- **Gate.** A `preprod-e2e` workflow, triggered on deployment success for preprod, runs `pnpm test:rls` and `pnpm test:e2e:integration` against preprod. Production promotion waits for it (GitHub environment protection rule on `production`).
- **Reset.** A guarded reset job (refuses any project ref other than preprod) re-applies seeds weekly or on demand so tests start from known data.
- **Code changes required.** The local-only guard in [local-supabase-env.mjs](../../scripts/e2e/local-supabase-env.mjs) gains an explicit `--target preprod` mode with a project-ref allowlist. The integration config accepts an external `PLAYWRIGHT_BASE_URL` with no `webServer`. Specs that create data must clean up after themselves or use unique prefixes.

### Tier C design: production synthetic smoke (read-only)

- A separate `playwright.prod-smoke.config.ts` and an `e2e/prod-smoke/` folder, with an allowlist of `@prod-safe` specs only.
- A fixture that aborts every non-GET request to the app origin and to Supabase, except the single password sign-in call, so a buggy spec cannot write.
- One dedicated production account with `account_kind = 'test'`, a random password stored only in a GitHub environment secret (rotated with the existing [ensure-latency-bench-account.mjs](../../scripts/accounts/ensure-latency-bench-account.mjs) pattern), and the lowest role that reaches the checked pages.
- Checks: sign in, load the dashboard and two or three critical read pages, assert no page errors, and read one API with the expected status. Then `pnpm verify:prod live <sha>`.
- Runs after production deploys, with explicit approval before the first enablement. It must not send notifications, trigger jobs, or appear in workforce views.

### Decisions needed before Tier B or C

| Decision | Options | Recommendation |
| --- | --- | --- |
| Preprod database | Revive the existing staging project / new project / Supabase Branching | Revive staging as preprod (reuses the existing workflow and secrets) |
| Preprod hosting | Vercel Preview of a `preprod` branch / Vercel custom environment | Custom environment if the plan allows it; otherwise a `preprod` branch |
| Release gate | Block production promotion on preprod E2E / advisory only | Advisory for 2 weeks to measure flakiness, then blocking |
| Sandbox integrations | Which Telegram bot, Resend key, and Inngest environment to use | Dedicated test bot and chat, Resend test key, separate Inngest environment |
| Production smoke account | Create `prod-smoke@example.com` (`test`, employee role) | Yes, read-only scope |

### Rollout order

1. Tier A (small): add a production-build mode to the real-stack config using [serve-web-prod.mjs](../../scripts/performance/serve-web-prod.mjs) and run it nightly in CI.
2. Tier C (small, high value): read-only production smoke with the write-blocking fixture, after approval of the account.
3. Tier B (medium, has cost): preprod project, environment, secrets, seed, and the `preprod-e2e` gate.
