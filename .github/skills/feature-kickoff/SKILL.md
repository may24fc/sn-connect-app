---
name: feature-kickoff
description: "Use when implementing a feature from a plan, or for any feature-sized SN Connect request. Sizes the work, then either runs it as a single agent or sets up a Paseo worktree workspace with implementer, verifier, and read-only researcher lanes. Triggers: build this feature, implement the plan, start phase N, kick off feature work."
argument-hint: "Feature slug and the plan, tracker, or request to implement"
user-invocable: true
disable-model-invocation: false
---

# Feature Kickoff

Decide the agent split yourself; do not ask the user to choose it.

## 1. Size the work first

- **Small and localized** (one area, no API, database, migration, or auth change): run it as a single agent in the current workspace. No split, no new workspace. Stop reading here.
- **Otherwise**: continue with the steps below.

## 2. Kickoff checklist

- Read `docs/features/<slug>/task-tracker.md` and `plan.md` if they exist.
- Run `pnpm e2e:affected` (or reason from the planned file set) to see which validation layers apply: `ui-mocked`, `real-stack`, `rls`.
- After creating the workspace, confirm the worktree setup ran: dependencies installed, and `.env.local` (root and `apps/web`) present with `NEXT_PUBLIC_SUPABASE_URL` pointing at `127.0.0.1`/`localhost`. If not, run `pnpm install` and `node scripts/worktree/setup-env.mjs` (see `paseo.json`).

## 3. Create a Paseo worktree workspace

- `create_workspace` with `isolation: "worktree"`, `mode: "branch-off"`, `baseBranch: "origin/main"` (explicit; a bare `main` may resolve to a stale local branch), and `branchName: "feat/<slug>"` or `"chore/<slug>"`.
- Start every agent **in that workspace**: `create_agent` with its `workspaceId`, so the agents appear there and not in the parent workspace.
- Prefer named profiles: `list_profiles`, pick `implementer` / `verifier` / `researcher` by their notes, and copy the profile's provider, model, `modeId`, `thinkingOptionId`, `systemPrompt`, and options into `create_agent`. If no profiles exist, fall back to `list_providers` / `list_models` and say so in your report.

## 4. Default lanes

1. **Implementer**: owns the source files for the feature.
2. **Verifier**: owns Playwright specs and tests, env and test-infrastructure fixes, browser screenshots, and the validation entries in `docs/features/<slug>/task-tracker.md`.
3. **Researcher/planner** (read-only): investigates the next phase or open questions. Makes no edits.

Add a second implementer only when the file sets are disjoint, for example a migration + API lane and a UI lane.

## 5. Rules for every lane

- Each agent's prompt lists the files it **owns** and the files it **must not touch**.
- Only one agent writes any given file, including the tracker.
- Read-only agents write nothing until the parent authorizes specific new files.
- Ask for short final reports. Long plans go to `docs/features/<slug>/plan.md`, not back into the chat.
- Give each agent the validation it owns, scaled by `AGENTS.md` "Proportional Validation" and "UI Verification With Playwright".
- The parent integrates results, does the final review, and never redoes a delegated task.

## 6. Before opening the PR

CI (`.github/workflows/pr-checks.yml`) rejects PRs that skip these:

- Any change under `apps/`, `packages/`, or `supabase/migrations/` needs a curated `CHANGELOG.md` entry under `## [Unreleased]`.
- The PR title is a conventional commit whose subject starts lowercase: `feat(uhp): add email column`, not `feat(uhp): Email column`.
- Code Quality runs Biome on changed files. Before pushing, run `pnpm exec biome ci $(git diff --name-only --diff-filter=AM origin/main...HEAD | grep -E '\.(m?js|tsx?|json)$')` and fix errors with `biome format --write`. Warnings don't fail CI. On Windows, reported CRLF-only differences are normalized by git and are not real failures.

## 7. When not to parallelize

- The work is a strict sequence (each step needs the previous step's output).
- The lanes would need to edit the same files.

In either case, run one agent, or run lanes one after another in the same workspace.
