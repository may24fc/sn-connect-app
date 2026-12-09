---
name: feature-kickoff
description: "Use when implementing a feature from a plan, or for any feature-sized SN Connect request. Sizes the work, then either runs it as a single agent or sets up a Paseo worktree workspace with the agent team pipeline (planner, implementer, verifier, code-reviewer, security-reviewer, releaser). Triggers: build this feature, implement the plan, start phase N, kick off feature work, agent team."
argument-hint: "Feature slug and the plan, tracker, or request to implement"
user-invocable: true
disable-model-invocation: false
---

# Feature Kickoff

Decide the agent split yourself; do not ask the user to choose it.

## 0. Provider rule (before sizing)

- Implementation always runs on Claude. Codex is review-only (`code-reviewer`).
- If you, the parent, are running on Codex, do not implement anything, even a small change. Start a Claude `implementer` agent (step 3 profiles) and act as the parent from there.
- Quota details are in step 4.

## 1. Size the work first

- **Small and localized** (one area, no API, database, migration, or auth change): one Claude agent implements it on its own branch, following [`implementer.md`](../../agents/implementer.md). If the change alters rendered UI, that agent runs the focused browser check itself, scaled by `AGENTS.md` "UI Verification With Playwright" (the affected route, one screenshot it actually looks at, no new console errors). It commits, then `code-reviewer` reviews that commit (step 4), and the step 6 gates run before the PR. Skip steps 2, 5, and 7. Reuse the current workspace only if it is a worktree already on this change's own feature branch. Otherwise (the user's main checkout, `main`, `dev`, a detached HEAD, or another feature's branch), create a worktree workspace per step 3 instead of switching that checkout's branch.
- **Otherwise**: continue with the steps below.

## 2. Kickoff checklist

- Read `docs/features/<slug>/task-tracker.md` and `plan.md` if they exist.
- Run `pnpm e2e:affected` (or reason from the planned file set) to see which validation layers apply: `ui-mocked`, `real-stack`, `rls`.
- After creating the workspace, confirm the worktree setup ran: dependencies installed, and `.env.local` (root and `apps/web`) present with `NEXT_PUBLIC_SUPABASE_URL` pointing at `127.0.0.1`/`localhost`. If not, run `pnpm install` and `node scripts/worktree/setup-env.mjs` (see `paseo.json`).

## 3. Create a Paseo worktree workspace

- `create_workspace` with `isolation: "worktree"`, `mode: "branch-off"`, `baseBranch: "origin/main"` (explicit; a bare `main` may resolve to a stale local branch), and `branchName: "feat/<slug>"` or `"chore/<slug>"`.
- Start every agent **in that workspace**: `create_agent` with its `workspaceId`, so the agents appear there and not in the parent workspace.
- Prefer named profiles: `list_profiles`, pick the profile named after each role (`planner`, `implementer`, `verifier`, `code-reviewer`, ...), and copy the profile's provider, model, `modeId`, `thinkingOptionId`, `systemPrompt`, and options into `create_agent`. If no profiles exist, fall back to `list_providers` / `list_models` and say so in your report.

## 4. Team and pipeline

Roles live in `.github/agents/` (team, sizes, and Paseo profile settings: [`.github/agents/README.md`](../../agents/README.md)):

`planner → implementer ∥ verifier → code-reviewer (+ security-reviewer if risky) → fixes → releaser`

- [`planner`](../../agents/planner.md) runs in Plan mode and returns the full plan in its final message; the parent writes it to `docs/features/<slug>/plan.md`. [`implementer`](../../agents/implementer.md) owns the source files; [`verifier`](../../agents/verifier.md) owns specs, tests, and tracker validation entries; [`code-reviewer`](../../agents/code-reviewer.md) and [`security-reviewer`](../../agents/security-reviewer.md) are read-only; [`releaser`](../../agents/releaser.md) runs the gates in step 6.
- **Review snapshot:** before every review handoff, the parent integrates and commits **all** lane deliverables (implementer code, verifier specs and tests, tracker entries); each lane commits its own files first, or hands them to the parent. That integrated commit is the candidate SHA. For each round, the parent gives the reviewers the exact base ref (the PR base; not always `origin/main` for stacked branches) and the candidate SHA, plus the round-1 base and SHA in round 2. Reviewers stop if `git status --porcelain` is not empty. They review `git diff <base>...<sha>`.
- There is one implementer at a time. Pick `implementer` (Opus) or `implementer-2` (Sonnet, high thinking) by difficulty, per [Choosing the implementer](../../agents/README.md#choosing-the-implementer): Opus for migrations, RLS, auth, admin-client access, new mutation or cache designs, concurrency, or open design questions; Sonnet for clearly specified work that copies an existing pattern. If `implementer-2` reports `Escalate to implementer`, restart the lane on Opus with its report and commit. Parallelism comes from the verifier, planner, and reviewer lanes running alongside it.

**Split by risk class** (user decision 2026-12-09): one PR per risk class (UI, untrusted parser, migrations/RLS/storage policies, auth/service role, scheduled jobs) when splitting saves time or review overhead. Rules in [README "Split PRs by risk class"](../../agents/README.md#split-prs-by-risk-class).

Team size by change type:

- **Small:** implementer + code-reviewer.
- **Hotfix:** implementer + verifier + code-reviewer.
- **Feature:** the full pipeline.
- **Read-only question:** researcher (Codex) only. Use the planner (Opus) only when the question becomes a feature plan.

**Quota rule:**

- Codex does read-only work: code review, security review and research. Claude does all planning, implementation, testing, and release work.
- **Research goes to Codex first** (user decision 2026-12-09):
  - Opus agents (lead, planner, implementer, security-reviewer) do not spend Claude quota on codebase research. Send it to the `researcher` profile (Codex): "where is X", "how does Y work", "what calls Z", impact analysis, prior art, existing components, test coverage gaps.
  - Send independent questions as parallel researcher agents, and keep working while they run.
  - Research yourself only when it is a single file you already know, or when it blocks you for less time than a researcher takes to start.
  - Decisions, plans and code stay with Claude. If Codex reports a limit, rerun the question on Claude Sonnet in Plan mode.
- Before launching, call `list_profiles` and read `usage`. If the Claude 5-hour window is above about 85%, prefer Sonnet profiles for non-critical lanes and tell the user.
- **Before each review round, check Codex usage too** (`list_profiles`). If the Codex 5-hour window is above about 95%, start that round on the Opus fallbacks straight away instead of waiting for a limit error. (UHP PR3 #55: both Codex lanes failed at once on credits mid-PR.)
- Security review: `security-reviewer-2` (Codex) first. When Codex reports a usage limit, rerun that round on the Claude Opus `security-reviewer` profile.
- If Codex is unavailable or over quota, run `code-reviewer.md` on Claude Opus (Plan mode).
- Profiles cap thinking at medium. Raise it only for one run on an unusually risky PR.

**Review gate:**

- A PR never opens with an unresolved Blocker from any required reviewer (code-reviewer, and security-reviewer when required).
- At most 2 review rounds. After round 2, remaining Blockers go to the user, who may allow one more narrow round that re-checks only the Blocker fix. Only Should-fix items may move into the PR description as follow-ups.
- **Never start a step that is waiting on user approval before the approval arrives.** (Retro PR1, 2026-12-09.)

**Working rules from the retros** (`docs/agents/retros.md`):

- **Independent PRs run in parallel.** At kickoff, say which PRs share no code and ask the user whether they can run at once. Each gets its own worktree from `origin/main`, its own team and its own release. (PR0 waited 48 min behind PR1.)
- **Ask user-only questions at once, batched together.** Don't wait for the next report. (11 min on PR1's critical path.)
- **Fix briefs state the rule, not the case.** For example: "An edit or re-check never silently changes the user's choice; list every path that can change it (edit, re-check, server refusal) and cover each." Don't name one case or a specific API. (PR2's Blocker 3 took four rounds, one case at a time.)
- **One full browser pass, after reviews finish.** Run unit tests in between. The first audit covers every result state at 390px. (PR2 rebuilt the browser run against three commits.)
- **Each reviewer gets a clean, separate copy of the code** pinned to the candidate SHA, for example `git worktree add --detach <dir> <sha>`, never the shared worktree. Delete the copy after the round. (A reviewer stopped on a dirty tree in PR1 and PR2.)
- security-reviewer is required when the diff touches auth or middleware, RLS policies, migrations, new or changed API routes, file uploads, or PII/payroll/bank/medical data.
- **Impact research on a table covers its writers through shared helpers.** First find every function that writes the table (e.g. `logActivity` for `audit_logs`), then split the research across the callers of each helper as well as the files that name the table. A grep for the table name alone misses most of them. (#45: the first pass missed 199 `logActivity` calls; code review caught it, and a second research pass cost about 7 min.)
- **A policy change is proven red, then green.** The verifier runs the new RLS spec against the old policy first, and the implementer holds its local `db:migrate:local` until then: the local database is shared. (#45: 4 cases failed before and passed after, at no extra wall-clock cost.)
- **A write you repair is a new write.** When a fix makes a silently failing write start succeeding, the plan reviews every field of that payload as if it were new data: PII, model or user free text, and secrets. The plan's sites table records the kept fields. (#47: model text derived from résumés in the repaired `evaluate-resume` audit row became a round-1 Blocker from both reviewers, costing an 8-min fix loop.)
- **Untrusted file formats: research and scope before the contract.** Before writing a contract that parses an uploaded binary or container format (zip, XLSX, PDF, images), send a Codex question on what the chosen library actually reads (parts, elements, memory growth, its zip or XML reader) and what real producers emit. The plan then states that **one parser both validates and extracts**: no preflight in front of a different parser, which disagrees with it on edge cases. If the format adds a new class of security risk, offer the user the simpler format (for example CSV) at kickoff, with the cost of each. (UHP PR3 #55: a preflight in front of `exceljs` failed two review rounds before the user dropped XLSX; about 115 min, 40% of the PR.)
- **Before the review gate, spec runs cover only the changed tests** (`--grep` or the changed spec files). Full spec runs happen once, in the post-gate browser pass. Long Playwright runs go in the background, not under a short command timeout. (UHP PR3 #55: full runs before round 1 put the verifier on the critical path for 66 min while the implementer sat idle for 78.)
- **Fix a test-infrastructure fault at its source the first time it costs a run.** Don't work around it in one spec and meet it again later. (UHP PR3 #55: the page guard crashed on multi-element `test.use` arrays in two separate passes.)
- **Lanes test only committed code.** The verifier runs its final tests against the implementer's commit, not the shared worktree's uncommitted files, and each lane runs `pnpm precheck --fix` only after committing its own files. (#47: two reports misattributed precheck failures across lanes and claimed files were uncommitted when they weren't, costing about 3 min of parent triage.)
- **Leads coordinate through the parent, and never rewrite a pushed branch.** Send every report, release report and urgent finding to the parent with `send_agent_prompt`; the lead's own session output does not reach it. Update an open PR branch only by merging `origin/main`, never by a rebase and force-push. Before a destructive action on a shared resource (for example `supabase db reset --local`), re-confirm the latest clearance right before acting; a later hold overrides an earlier go. (Storage key binding retro: reports missed the parent for about 30 min, one PR branch was force-pushed, and a reset ran just before a hold arrived.)

## 5. Rules for every lane

- Each agent's prompt lists the files it **owns** and the files it **must not touch**.
- Only one agent writes any given file, including the tracker.
- **Lanes in one worktree share one git index.** Stage only your own files by path (`git add <paths>`, never `git add -A` or `git commit -a`), format only the files you own, and keep each file's line endings. Before each commit, check that `git diff --cached --numstat` shows only the lines you meant to change. (UHP PR3 #55: one lane committed another lane's staged deletion, two directory-wide format runs had to be reverted, and a CRLF conversion turned a one-line CHANGELOG edit into a whole-file conflict.)
- Read-only agents write nothing until the parent authorizes specific new files.
- Plan-mode agents (planner, researcher, a Claude reviewer) return results as a final message. If one still requests `ExitPlanMode`, deny it without interrupting (`interrupt: false`) and take the result from its message; an interrupted denial shows the agent as an error.
- Ask for short final reports. The planner's plan is the exception: the parent saves it to `docs/features/<slug>/plan.md`.
- A lead agent that has a parent agent sends every report the parent needs (escalations, review findings, research verdicts, the release report) to that parent with `send_agent_prompt`. Its chat text reaches only its own session. (Retro #50: two finding sets didn't reach the parent until it asked.)
- Give each agent the validation it owns, scaled by `AGENTS.md` "Proportional Validation" and "UI Verification With Playwright".
- The parent integrates results, does the final review, and never redoes a delegated task.
- Real-auth Playwright runs (`PLAYWRIGHT_MOCK_AUTH=false`, and the integration config) sign in once in global setup (`e2e/warm-up.ts`) so cold `next dev` compiles don't time out the first spec. If a first login still times out, check the warm-up log line before raising spec timeouts.

## 6. Before opening the PR

**Merging into `main` deploys to production** (Vercel GitHub integration; see `.github/workflows/README.md`). Before the merge, the releaser records evidence for all five production gates in [`releaser.md`](../../agents/releaser.md) step 3, pushes any backward-compatible migrations to production first, and merges without asking when the merge conditions in `releaser.md` hold (checks pass, no Blocker or security risk). After the merge, give the user an overview of what changed and what they can check.

- **Production steps run from the top-level session**, in the main checkout: the linked dry run, `db push --linked`, the merge, and `verify-production`. Worktrees are not linked to production, and agent sessions cannot run those steps. A lead agent stops at the gate and reports the head SHA plus its gate evidence. Retro 2026-12-09: retrying in agent sessions caused a false "run `supabase login`" blocker.
- **Edge functions deploy by hand.** Merging does not deploy `supabase/functions/**`, and CI only type-checks it (the `Edge Functions` job, `pnpm check:edge`). If the merged diff touches it, the top-level session runs `pnpm check:edge -- --all`, then deploys exactly the changed functions (all of them if `_shared/**` or the root `deno.json` changed) with `pnpm exec supabase functions deploy <name> --project-ref <ref> --no-verify-jwt`, and records the deployed list in the release report. Details: `releaser.md` step 4(d) and `docs/deployment/EDGE_FUNCTIONS.md`. Production ran five-month-stale function code before this step existed.
- **The repository is public. Security fixes disclose only what the diff already shows.** Commit messages, PR bodies, retros and `docs/` never carry working exploit inputs or any vulnerability that isn't fixed yet. Out-of-scope security findings go to the parent in a direct report, for private tracking such as a GitHub security advisory. The regression test may hold the attack inputs, because it ships with the fix. Retro #50: the first PR body was denied by the permission classifier, and one commit message had already published an attack example.
- **No credential literals in committed files, not even local defaults** such as `postgres` or `password=`. Read them from env vars (`PGPASSWORD`, `E2E_SAMPLE_PASSWORD`). GitGuardian scans every commit in the PR, and a finding can't be cleared without rewriting history. Retro 2026-12-09: this cost one user decision on #34 and a repeat finding on #36. `pnpm precheck` runs the credential check on the lines a PR adds.
- **"Green" needs a mergeable PR and a PR Checks run for the head SHA.** GitHub doesn't run `pull_request` workflows on a PR that conflicts with its base, so the checks list can look green with only the external checks present. The release report states `mergeable == MERGEABLE` and the PR Checks run ID for the head SHA. If the PR conflicts, merge `origin/main`, re-validate the paths the merge touched, and push. (UHP PR3 #55: a release report said green on a CONFLICTING PR; `main` had moved 16 commits, and the merge exposed a staging-scope gap.)
- **Releaser order:** push and open the PR first, then run `pnpm build:web` while CI runs. Skip the linked dry run when the PR has no migration. (PR0's releaser lost 3.3 min doing these in sequence.)

CI (`.github/workflows/pr-checks.yml`) rejects PRs that skip these:

- Any change under `apps/`, `packages/`, or `supabase/migrations/` needs a curated `CHANGELOG.md` entry under `## [Unreleased]`.
- The PR title is `type(scope): subject` (`amannn/action-semantic-pull-request` in `pr-checks.yml`):
  - `type` is one of `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`. There is no `ci` or `build` type; use `chore(ci): ...`.
  - A scope is required: `feat(uhp): ...`, not `feat: ...`.
  - The subject matches `^[a-z].+$`: a lowercase ASCII letter followed by at least one more character. `feat(uhp): add email column` passes; `feat(uhp): Email column` and `fix(ui): a` fail.
  - The check runs only on `pull_request` events `opened`, `synchronize`, and `reopened` targeting `main` or `dev`, not on title edits. After fixing a title with `gh pr edit`, rerun the PR Checks workflow run: `gh run rerun <run-id> --failed` reruns every failed job in that run, and the action fetches the current title.
- **Before every push, commit and run `pnpm precheck`.** It is the exact script CI's Code Quality job runs: Biome (new files block, modified files warn), spec hygiene, the UI guard, the credential check and the edge function type check (skipped when `deno` isn't installed). Don't run the individual commands from memory. `pnpm precheck --fix` applies Biome's safe fixes, including format and import order. Add `--typecheck` to include the typecheck. Judge the result by the exit code or the last line (`precheck: PASSED` / `precheck: FAILED (...)`), never by trimmed output. On Windows, CRLF-only Biome differences are normalized by git and are not real failures.

## 7. Retrospective after every release

After each PR merges (or is abandoned), the lead agent writes a short retrospective. The goal is to find time that was spent without buying safety or quality, and to remove it from the process for the next PR.

1. **Measure:** record the wall-clock time of each phase from Paseo activity and git/CI timestamps:
   - plan
   - implement
   - verify
   - each review round
   - fixes
   - CI
   - waiting on the user
   - release
2. **Classify every phase over 10 minutes, and every rework loop:**
   - **Necessary:** it caught or prevented a real defect.
   - **Avoidable:** rework, a wrong assumption, missing setup, a flaky or slow tool, unclear instructions, a duplicated check, or waiting on something that could have run in parallel.
   - **Blocked on user:** say whether the question could have been asked earlier or batched with another.
3. **Act:** propose at most three changes, each tied to a measured cost, for example "Add X to the kickoff checklist: it cost 25 min of rework in PR1". Apply small changes yourself in a `docs(agents)` or `chore` PR (`releaser.md` merge rules apply). Changes that affect a user decision go to the parent.
4. **Record:** add an entry of 15 lines or fewer to `docs/agents/retros.md` (newest first): the PR, the phase times, the avoidable costs, and the changes made or proposed. Also note which implementer ran (`implementer` or `implementer-2`), whether it escalated, and whether that was the right pick, plus how many research questions went to Codex.
5. **Spot repeats:** every fifth entry, or when the same waste appears twice, the parent reads the whole log and fixes the repeated cause at its source (a skill, a role file, a script or CI).

**Never cut for speed:**
- the production gates in `releaser.md`;
- required security review;
- migration validation;
- the validation that `AGENTS.md` "Proportional Validation" requires.

Speed comes from removing waste, not checks.

## 8. When not to parallelize

- The work is a strict sequence (each step needs the previous step's output).
- The lanes would need to edit the same files.

In either case, run one agent, or run lanes one after another in the same workspace.
