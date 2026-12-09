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
- There is one implementer. Parallelism comes from the verifier, planner, and reviewer lanes running alongside it.

Team size by change type:

- **Small:** implementer + code-reviewer.
- **Hotfix:** implementer + verifier + code-reviewer.
- **Feature:** the full pipeline.
- **Read-only question:** planner or researcher only.

**Quota rule:**

- Codex is review-only (`code-reviewer`). Claude does all planning, implementation, testing, and release work.
- Before launching, call `list_profiles` and read `usage`. If the Claude 5-hour window is above about 85%, prefer Sonnet profiles for non-critical lanes and tell the user.
- If Codex is unavailable or over quota, run `code-reviewer.md` on Claude Opus (Plan mode).
- Profiles cap thinking at medium. Raise it only for one run on an unusually risky PR.

**Review gate:**

- A PR never opens with an unresolved Blocker from any required reviewer (code-reviewer, and security-reviewer when required).
- At most 2 review rounds. After round 2, remaining Blockers stop the pipeline and go to the user. Only Should-fix items may move into the PR description as follow-ups.
- security-reviewer is required when the diff touches auth or middleware, RLS policies, migrations, new or changed API routes, file uploads, or PII/payroll/bank/medical data.

## 5. Rules for every lane

- Each agent's prompt lists the files it **owns** and the files it **must not touch**.
- Only one agent writes any given file, including the tracker.
- Read-only agents write nothing until the parent authorizes specific new files.
- Plan-mode agents (planner, researcher, a Claude reviewer) return results as a final message. If one still requests `ExitPlanMode`, deny it without interrupting (`interrupt: false`) and take the result from its message; an interrupted denial shows the agent as an error.
- Ask for short final reports. The planner's plan is the exception: the parent saves it to `docs/features/<slug>/plan.md`.
- Give each agent the validation it owns, scaled by `AGENTS.md` "Proportional Validation" and "UI Verification With Playwright".
- The parent integrates results, does the final review, and never redoes a delegated task.

## 6. Before opening the PR

**Merging into `main` deploys to production** (Vercel GitHub integration; see `.github/workflows/README.md`). Before the merge, the releaser records evidence for all five production gates in [`releaser.md`](../../agents/releaser.md) step 3, pushes any backward-compatible migrations to production first, and merges without asking when the merge conditions in `releaser.md` hold (checks pass, no Blocker or security risk). After the merge, give the user an overview of what changed and what they can check.

CI (`.github/workflows/pr-checks.yml`) rejects PRs that skip these:

- Any change under `apps/`, `packages/`, or `supabase/migrations/` needs a curated `CHANGELOG.md` entry under `## [Unreleased]`.
- The PR title is `type(scope): subject` (`amannn/action-semantic-pull-request` in `pr-checks.yml`):
  - `type` is one of `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`. There is no `ci` or `build` type; use `chore(ci): ...`.
  - A scope is required: `feat(uhp): ...`, not `feat: ...`.
  - The subject matches `^[a-z].+$`: a lowercase ASCII letter followed by at least one more character. `feat(uhp): add email column` passes; `feat(uhp): Email column` and `fix(ui): a` fail.
  - The check runs only on `pull_request` events `opened`, `synchronize`, and `reopened` targeting `main` or `dev`, not on title edits. After fixing a title with `gh pr edit`, rerun the PR Checks workflow run: `gh run rerun <run-id> --failed` reruns every failed job in that run, and the action fetches the current title.
- Code Quality runs Biome on changed files. Before pushing, run `pnpm exec biome ci $(git diff --name-only --diff-filter=AM origin/main...HEAD | grep -E '\.(m?js|tsx?|json)$')` and fix errors with `biome format --write`. Warnings don't fail CI. On Windows, reported CRLF-only differences are normalized by git and are not real failures.

## 7. When not to parallelize

- The work is a strict sequence (each step needs the previous step's output).
- The lanes would need to edit the same files.

In either case, run one agent, or run lanes one after another in the same workspace.
