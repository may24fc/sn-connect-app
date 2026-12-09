# Dev Workflow Task Tracker

## Current Status

Agent instructions, shared skills, Paseo worktree auto-setup, persistent Playwright dist dirs, an opt-in frozen-clock fixture, real-auth spec routing, the production-migration policy, and removal of the broken GitHub Vercel workflow are implemented on `chore/dev-workflow`. Two parallel agents did the work: an instructions/skills/setup lane and an e2e lane. The parent reviewed and integrated it.

## Tasks

### Done
- [x] Add `feature-kickoff` skill (work sizing, Paseo worktree workspace from `origin/main`, implementer/verifier/researcher lanes, ownership rules, pre-PR CI rules: CHANGELOG entry for `apps/`/`packages/`/migrations and a lowercase conventional PR subject) - 2026-12-09; `.github/skills/feature-kickoff/SKILL.md`, `.claude/skills/feature-kickoff/SKILL.md`; diff reviewed, paths and commands checked against `package.json`, `pr-checks.yml`, and the Paseo MCP tool schemas
- [x] Bring `reuse-existing-ui` skill into the repo (copied verbatim from the Codex-only `~/.codex/skills/` copy; no sibling files) and point `AGENTS.md` "Existing UI Components" at it - 2026-12-09; `.github/skills/reuse-existing-ui/SKILL.md`, `.claude/skills/reuse-existing-ui/SKILL.md`, `AGENTS.md`; diff reviewed
- [x] Track `.claude/skills/` while keeping the rest of `.claude/` ignored - 2026-12-09; `.gitignore` (`.claude/*` + `!.claude/skills/`); `git check-ignore` confirms `.claude/settings.local.json` is still ignored
- [x] De-duplicate `CLAUDE.md`: replace the stricter Playwright, tracker, optimization, and latency restatements with pointers to the proportional `AGENTS.md` sections; add a Feature Kickoff pointer - 2026-12-09; `CLAUDE.md` (96 -> about 72 lines); diff reviewed
- [x] Resolve the production-migration approval conflict. User decision 2026-12-09: production migrations for a user-requested release need no separate approval once gates pass. Added the gate that `supabase db push --linked --dry-run` must list only the feature's own migrations. `pnpm db:migrate` is still never a validation step, and backfill `:apply` against production still needs approval - 2026-12-09; `CLAUDE.md` "Environment Safety", `AGENTS.md` "Supabase Environments"; diff reviewed
- [x] Paseo worktree auto-setup - 2026-12-09; `paseo.json`, `scripts/worktree/setup-env.mjs`, `AGENTS.md` ("Worktrees and Feature Kickoff"). Manual tests: missing `PASEO_SOURCE_CHECKOUT_PATH` exits 1; the first run against the main checkout copied root and `apps/web` `.env.local` (host `127.0.0.1`) and skipped `apps/www` (no source); a rerun skipped both; a non-local source exited 1 and wrote nothing; a mixed source exited 1 with no partial copy
- [x] Persistent Playwright dist dirs instead of wiping `apps/web/.next` on every run - 2026-12-09; `scripts/playwright/start-playwright-web.js`, `playwright.config.ts`. The wipe came from `e9544016` (2026-03-29): `NEXT_PUBLIC_ENABLE_MOCK_AUTH` is inlined at compile time, so a cache shared with `pnpm dev:web` could serve the wrong auth mode. Mock auth now builds into `.next-playwright` (port 3002) and real auth into `.next-playwright-real` (port 3004). A fingerprint stamp in `<dist>/cache/` (auth mode plus a hash of every `NEXT_PUBLIC_*` value; values are not stored) clears the dir only when it changes. Reuse, mode switch, and env change were tested. Timing, wall clock, `telegram-disconnect.spec.ts` `@smoke`, local, 1/1 passed each run: before cold 62 s; after cold 56 s; after warm 52 s. Server side `/login` compiles in 3.9 s warm vs 13 s cold. The end-to-end gain is small for this spec because its body takes about 28 s; multi-route specs gain more. It also stops clobbering a running `pnpm dev:web`
- [x] Opt-in frozen clock fixture: `test.use({ fixedNow: '<ISO>' })` in `e2e/fixtures` calls `page.clock.setFixedTime` before navigation - 2026-12-09; `e2e/fixtures/index.ts`
- [x] Fix `e2e/uhp-custom-date-range.spec.ts` (date rot plus two locators broken by the client-list date filter) - 2026-12-09; `fixedNow` 2026-10-15; locators scoped to the metrics section; `PLAYWRIGHT_MOCK_AUTH=false pnpm exec playwright test e2e/uhp-custom-date-range.spec.ts` passed 2/0/0 (pass/fail/skip). Layer: ui-mocked APIs with a real local auth session; screenshots inspected. Still in the hygiene allow-list for one deliberate `waitForTimeout(300)`
- [x] Route real-auth specs correctly - 2026-12-09; `e2e/spec-map.json` `realAuthSpecs`, `scripts/e2e/affected-specs.mjs` (prints the `PLAYWRIGHT_MOCK_AUTH=false` command), `scripts/e2e/check-spec-hygiene.mjs`, `e2e/fixtures/index.ts` (fixture specs fail fast under mock auth instead of timing out on a 404)
- [x] Remove `.github/workflows/vercel-deploy.yml` - 2026-12-09; it needed `VERCEL_TOKEN`/`VERCEL_ORG_ID`/`VERCEL_PROJECT_ID` secrets that were never configured, so it failed on every run since 2026-07, and became visible on PRs after `ad44f77c` retargeted it to `main`. Deploys use the Vercel GitHub integration. `.github/workflows/README.md` notes the removal; the older Vercel setup guides in `.github/workflows/` and `docs/deployment/` are marked historical but not rewritten
- [x] Update the `.next` wipe notes in `AGENTS.md` and `CLAUDE.md` to the new dist dirs, real-auth routing, and `fixedNow` - 2026-12-09; diff reviewed

### In Progress

### Deferred
- [ ] Verify `paseo.json` setup end to end in a freshly created Paseo worktree - Paseo reads `paseo.json` from the base branch; resume after this branch merges to `main`
- [ ] Migrate `e2e/uhp-call-toggle.spec.ts` to `e2e/fixtures` + `fixedNow` - it was fixed on `feat/uhp-outreach-import` (PR #25) with a raw `page.clock.setFixedTime`; resume after both branches merge
- [ ] Other date-sensitive specs (found by code reading; not changed or run): `uhp-vp-monthly-chart` ("Dec 2026 Not reported", likely breaks in 2027), `uhp-vp-standards` (`Q4 2026` option), `payout-schedule-verification` (hand-faked `Date`; could use `fixedNow`) - resume when one fails or is next touched
- [ ] Rewrite or delete the historical Vercel GitHub Actions setup guides (`.github/workflows/DEPLOYMENT_*.md`, `SETUP_COMPLETE.md`, `VERCEL_SETUP.md`, `docs/deployment/*`) - low value; resume if they mislead someone

### Skipped
- [ ] Paseo `scripts` services (e.g. a `web` dev server) in `paseo.json` - dev ports are hard-coded and cannot bind `$PASEO_PORT` with a cross-platform command; reconsider if the dev scripts accept a port from the environment

### Blocked

## Session History
- 2026-12-09: Audit found `CLAUDE.md` restating `AGENTS.md` process rules in stricter absolute form, Playwright cold-building on every run, manual per-worktree setup, date-rotting specs, and undocumented real-auth specs. Two Paseo agents implemented the fixes in parallel with disjoint file ownership; the parent reviewed and integrated them, set `baseBranch` to `origin/main` in the kickoff skill, recorded the user's production-migration decision with a dry-run gate, deleted the broken Vercel workflow, and added the CI PR rules (changelog, lowercase subject) learned from PR #25 to the kickoff skill. Validation: setup-script tests, `uhp-custom-date-range` 2/0/0 under real auth, smoke-spec timing 62/56/52 s, `pnpm e2e:hygiene`. Risks: Paseo's Windows setup shell is undocumented (commands kept shell-agnostic); `next dev` rewrites `apps/web/next-env.d.ts` and `tsconfig.json` during runs, so revert them before committing.
