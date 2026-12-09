# SN Connect Agent Team

These role files are the single source for the SDLC agent team. Claude Code, Codex, and Paseo agents all read them. Each Paseo profile's system prompt points at one file, so changing the role here changes the agent everywhere.

The older `*.agent.md` files in this folder (`ai-orchestrator`, `security-audit`) are GitHub Copilot agents and are not part of this team.

## Team

| Role file | Model | Mode | Responsibility |
|---|---|---|---|
| [`planner.md`](planner.md) | Claude Opus | Plan (read-only) | Returns a plan in its final message (the parent saves it to `docs/features/<slug>/plan.md`): acceptance criteria, affected files, migrations, risks, open questions, recommended team |
| [`researcher.md`](researcher.md) | Codex `gpt-6.2-sol` | auto-review, read-only by prompt | **Primary research lane.** Opus agents send codebase questions here first. Fallback: Claude Sonnet, Plan mode |
| [`implementer.md`](implementer.md) | Claude Opus | Auto | The only implementer. Owns the listed source files, fixes reviewer Blockers |
| [`verifier.md`](verifier.md) | Claude Sonnet | Auto | Specs and tests, test infrastructure, screenshots, validation layers, tracker validation entries |
| [`code-reviewer.md`](code-reviewer.md) | Codex `gpt-6.2-sol` | auto, read-only by prompt | Reviews `git diff <base>...<sha>` (base ref and commit from the parent) before the PR. No edits |
| [`security-reviewer-2.md`](security-reviewer-2.md) | Codex `gpt-6.2-sol` | auto-review + plan_mode, read-only by prompt | **First choice** for security review, same scope as below |
| [`security-reviewer.md`](security-reviewer.md) | Claude Opus | Plan (read-only) | Security review when the diff touches auth, RLS, migrations, API routes, uploads, or sensitive data. Fallback when Codex hits a limit |
| [`releaser.md`](releaser.md) | Claude Sonnet | Auto | Pre-PR gates, CI, production migration gates, post-deploy verification |
| [`maintainer.md`](maintainer.md) | Claude Haiku | Auto | Optional scheduled reports: nightly merge review, weekly dependency audit, date-sensitive specs |

## Pipeline

```
planner → implementer ∥ verifier → code-reviewer (+ security-reviewer if risky) → fixes → releaser
```

- The planner never writes files; the parent saves its plan to `docs/features/<slug>/plan.md`.
- The verifier writes specs from the plan's acceptance criteria while the implementer builds.
- There is always exactly one implementer. Parallelism comes from the verifier, planner, and reviewer lanes, not from extra implementers.
- **Review snapshot:** before every review handoff, the parent integrates and commits **all** lane deliverables (implementer code, verifier specs and tests, tracker entries); each lane commits its own files first, or hands them to the parent. That integrated commit is the candidate SHA. For each round, the parent gives the reviewers the exact base ref (the PR base; not always `origin/main` for stacked branches) and the candidate SHA, plus the round-1 base and SHA in round 2. Reviewers stop if `git status --porcelain` is not empty.
- **Review gate:** a PR never opens with an unresolved Blocker from any required reviewer (`code-reviewer`, and `security-reviewer` when required). At most 2 rounds. After round 2, remaining Blockers go to the user, who may allow one more narrow round that re-checks only the Blocker fix and never re-reviews the whole PR (user decision 2026-12-09). Only Should-fix items may move into the PR description as follow-ups.
- **Retrospective:** after every release, the lead runs the retrospective in the feature-kickoff skill, section 7, and logs it in `docs/agents/retros.md`.
- **Merging into `main` is a production deployment** (the Vercel GitHub integration deploys `main`; see `.github/workflows/README.md`). All five production gates in [`releaser.md`](releaser.md) need recorded evidence before the merge. Migrations must be backward compatible with the live code and are pushed to production before the dependent code merges. The releaser merges without asking only when checks pass, review leaves no Blocker or security risk, and the gates have evidence (conditions in [`releaser.md`](releaser.md)), then sends the user a "what to check" overview.
- `security-reviewer` is required when the diff touches auth or middleware, RLS policies, migrations, new or changed API routes, file uploads, or PII/payroll/bank/medical data.

## Team size by change type

| Change | Team |
|---|---|
| Read-only question | `planner` or `researcher` only |
| Small (one area, no API, database, migration, or auth change) | implementer + code-reviewer |
| Hotfix | implementer + verifier + code-reviewer |
| Feature | the full pipeline |

Add `security-reviewer` to any of these when its triggers apply. See `.github/skills/feature-kickoff/SKILL.md` for the kickoff steps.

## Quota rule

- **Claude** (Team Premium seat) does all planning, implementation, testing, and release work.
- **Codex** (Standard seat, much lower limits) is for code review only. Never assign it implementation or maintenance. A parent running on Codex starts a Claude `implementer` instead of implementing, even for small changes.
- Before launching agents, call `list_profiles` and read `usage`. If the Claude 5-hour window is above about 85%, use Sonnet profiles for non-critical lanes and tell the user.
- **Security review runs on Codex first** (`security-reviewer-2`, user decision 2026-12-09). When Codex reports a usage limit, rerun the same round, with the same base and SHA, on the Claude Opus `security-reviewer` profile.
- If Codex is unavailable or over quota, run `code-reviewer.md` on Claude Opus (Plan mode, medium thinking).
- **Thinking is capped at medium** in every profile to protect quota. For an unusually risky PR, the parent may raise thinking for that one run; the profiles stay at medium.

## Paseo profile settings

Enter these in the Paseo UI. Every system prompt is `Follow .github/agents/<profile-name>.md and the repo AGENTS.md`.

| Profile | Status | Provider | Model | Mode | Thinking | When to use (notes) |
|---|---|---|---|---|---|---|
| `planner` | **New** | claude | `claude-opus-5-5` | Plan | medium | Feature plans: returns the plan (criteria, files, risks, team); the parent saves `plan.md` |
| `implementer` | Unchanged | claude | `claude-opus-5-5` | Auto | medium | The only implementer; owns the listed source files; fixes review Blockers |
| `verifier` | Unchanged | claude | `claude-sonnet-5-5` | Auto | medium | Playwright and tests, test-infra fixes, screenshots, tracker validation entries |
| `researcher` | **Changed 2026-12-09:** Claude Sonnet to Codex | codex | `gpt-6.2-sol` | auto-review | medium | Primary lane for codebase research from Opus agents; never edits |
| `code-reviewer` | **New** | codex | `gpt-6.2-sol` | auto | medium | Pre-PR review of `<base>...<sha>` given by the parent; review only, no edits |
| `security-reviewer-2` | **New** (2026-12-09) | codex | `gpt-6.2-sol` | auto-review, `plan_mode` on | medium | First choice for security review; same triggers as `security-reviewer` |
| `security-reviewer` | Fallback | claude | `claude-opus-5-5` | Plan | medium | Security review when Codex hits a usage limit |
| `releaser` | **New** | claude | `claude-sonnet-5-5` | Auto | medium | Changelog, PR title, Biome, CI, production migration gates, post-deploy checks |
| `maintainer` | **New** (optional) | claude | `claude-haiku-5-5` | Auto | medium | Scheduled report-only jobs; set up when schedules are wanted |

Notes:

- Codex has no read-only sandbox mode in Paseo, so `code-reviewer` is read-only only by its prompt. Codex also offers a "Plan" collaboration toggle; it was not tested as an enforcement mechanism, so the prompt remains the guard.
- `researcher` runs on Codex (2026-12-09), read-only by its prompt. When Codex reports a limit, rerun the question on Claude Sonnet in Plan mode.
