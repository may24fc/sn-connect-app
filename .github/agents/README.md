# SN Connect Agent Team

These role files are the single source for the SDLC agent team. Claude Code, Codex, and Paseo agents all read them. Each Paseo profile's system prompt points at one file, so changing the role here changes the agent everywhere.

The older `*.agent.md` files in this folder (`ai-orchestrator`, `security-audit`) are GitHub Copilot agents and are not part of this team.

## Team

| Role file | Model | Mode | Responsibility |
|---|---|---|---|
| [`planner.md`](planner.md) | Claude Opus | Plan (read-only) | Returns a plan in its final message (the parent saves it to `docs/features/<slug>/plan.md`): acceptance criteria, affected files, migrations, risks, open questions, recommended team |
| [`researcher.md`](researcher.md) | Codex `gpt-6.2-sol` | auto-review, read-only by prompt | **Primary research lane.** Opus agents send codebase questions here first. Fallback: Claude Sonnet, Plan mode |
| [`implementer.md`](implementer.md) | Claude Opus | Auto | Implementer for hard or risky lanes. Owns the listed source files, fixes reviewer Blockers |
| [`implementer-2.md`](implementer-2.md) | Claude Sonnet, high thinking | Auto | Implementer for well-specified, pattern-following lanes. Same ownership; escalates to `implementer` |
| [`verifier.md`](verifier.md) | Claude Sonnet | Auto | Specs and tests, test infrastructure, screenshots, validation layers, tracker validation entries |
| [`code-reviewer.md`](code-reviewer.md) | Codex `gpt-6.2-sol` | auto, read-only by prompt | Reviews `git diff <base>...<sha>` (base ref and commit from the parent) before the PR. No edits |
| [`security-reviewer-2.md`](security-reviewer-2.md) | Codex `gpt-6.2-sol` | auto-review + plan_mode, read-only by prompt | **First choice** for security review, same scope as below |
| [`security-reviewer.md`](security-reviewer.md) | Claude Opus | Plan (read-only) | Security review when the diff touches auth, RLS, migrations, API routes, uploads, or sensitive data. Fallback when Codex hits a limit |
| [`releaser.md`](releaser.md) | Claude Sonnet | Auto | Pre-PR gates, CI, production migration gates, post-deploy verification |
| [`maintainer.md`](maintainer.md) | Claude Haiku | Auto | Optional scheduled reports: nightly merge review, weekly dependency audit, date-sensitive specs |
| [`consultant.md`](consultant.md) | Claude Fable 5.2 | Plan (read-only) | Independent second opinion, used sparingly: plan review before a first migration or security-sensitive PR, Blocker tie-breaks, evaluation bars before a flag flip, recurring failures. Gets the artifact, not the lead's conclusion |

## Pipeline

```
planner → implementer ∥ verifier → code-reviewer (+ security-reviewer if risky) → fixes → releaser
```

- The planner never writes repo files; the parent saves its plan to `docs/features/<slug>/plan.md`, copying it from the planner's plan file when the plan is long (see [Output size and completeness](#output-size-and-completeness)).
- The verifier writes specs from the plan's acceptance criteria while the implementer builds.
- There is always exactly one implementer at a time, either `implementer` (Opus) or `implementer-2` (Sonnet); see [Choosing the implementer](#choosing-the-implementer). Parallelism comes from the verifier, planner, and reviewer lanes, not from extra implementers.
- **Review snapshot:** before every review handoff, the parent integrates and commits **all** lane deliverables (implementer code, verifier specs and tests, tracker entries); each lane commits its own files first, or hands them to the parent. That integrated commit is the candidate SHA. For each round, the parent gives the reviewers the exact base ref (the PR base; not always `origin/main` for stacked branches) and the candidate SHA, plus the round-1 base and SHA in round 2. Reviewers stop if `git status --porcelain` is not empty.
- **Review gate:** a PR never opens with an unresolved Blocker from any required reviewer (`code-reviewer`, and `security-reviewer` when required). At most 2 rounds. After round 2, remaining Blockers go to the user, who may allow one more narrow round that re-checks only the Blocker fix and never re-reviews the whole PR (user decision 2026-12-09). Only Should-fix items may move into the PR description as follow-ups.
- **Retrospective:** after every release, the lead runs the retrospective in the feature-kickoff skill, section 7, and logs it in `docs/agents/retros.md`.
- **Merging into `main` is a production deployment** (the Vercel GitHub integration deploys `main`; see `.github/workflows/README.md`). All five production gates in [`releaser.md`](releaser.md) need recorded evidence before the merge. Migrations must be backward compatible with the live code and are pushed to production before the dependent code merges. The releaser merges without asking only when checks pass, review leaves no Blocker or security risk, and the gates have evidence (conditions in [`releaser.md`](releaser.md)), then sends the user a "what to check" overview.
- `security-reviewer` is required when the diff touches auth or middleware, RLS policies, migrations, new or changed API routes, file uploads, or PII/payroll/bank/medical data.

## Output size and completeness

Paseo caps a single agent message (a 36 KB plan was cut mid-sentence on 2026-12-11). The only sign is a small "This message was capped" note, which the parent may not see. Every role follows these rules so that a long deliverable is never silently truncated:

1. **Budget.** A final message stays under **20 KB**.
2. **End marker.** Every deliverable ends with its own last line: `END OF PLAN`, `END OF REPORT`, `END OF REVIEW`, or `END OF PART k/N`. Saved files end with the same marker as an HTML comment, for example `<!-- END OF PLAN -->`.
3. **Longer deliverables:**
   - **Roles that write files** (implementers, verifier, releaser) put the artifact in its repo path and return the path plus a summary.
   - **The planner** (Plan mode) writes the full plan to its Plan-mode plan file, ending with `<!-- END OF PLAN -->`, and returns the file path, the 5-line summary and `END OF PLAN`.
   - **Read-only Codex roles** (researcher, reviewers) split the deliverable into parts of 20 KB or less. Each part ends with `END OF PART k/N`, and the role waits for the parent's `continue`. Reviewers order findings Blocker, then Should-fix, then Nit, so any loss hits the least important items.
4. **Parent check.** Before saving, quoting, or acting on a deliverable, the parent confirms that the end marker is present, both in the message and in any copied file. If it's missing, the deliverable is incomplete: ask the agent for the remainder from its last complete heading. Never fill the gap from memory.

## Provider content filters (Codex)

OpenAI screens Codex sessions for cybersecurity risk. A flagged turn ends with `[System Error] This content was flagged for possible cybersecurity risk` and returns nothing usable. It happened twice on 2026-12-11. One was a markdown security review whose brief listed bypass techniques; the other was a run that opened a terminal to probe behavior. Every Codex role (researcher, code-reviewer, security-reviewer-2) and every brief sent to one follows these rules:

1. **Defensive framing.** Describe a defect by the rule it breaks: who could reach what data or action, through which entry point (`file:line`), which check is missing, and the fix. Do not write exploit inputs, payload or bypass strings, encoding tricks, numbered attack walkthroughs, or proof-of-concept scripts. The regression test the implementer writes may hold concrete inputs; the review never does.
2. **Briefs.** The parent states requirements as properties to verify ("only `https:`, `mailto:` and same-origin paths reach an `href`"), not as a list of attack techniques to try. Point at the code and the invariant, and let the reviewer find the cases.
3. **No probing.** Read-only Codex roles do not open terminals, send keystrokes, start servers or send requests to confirm a finding. Anything that needs runtime confirmation is reported as unconfirmed.
4. **On a flag, switch; don't rephrase-loop.** The parent reruns the same round, with the same base and candidate SHA and a defensively worded brief, on the Claude fallback: Opus `security-reviewer` for security review, Opus Plan for code review, Sonnet Plan for research. One flagged turn uses the fallback; the parent does not retry on Codex. The retro counts flags next to usage-limit fallbacks.

## Shared machine: test lanes and cleanup

Several worktrees share one laptop, so local test runs follow these rules (details in `AGENTS.md` "Running and reporting"):

- **One Playwright lane by default.** Every local Playwright run waits for a machine-wide lane (`PLAYWRIGHT_MAX_LANES`, default 1) and prints who holds it. Queued is not failed: run Playwright in the background and let it wait. Only the user or the capacity scheduler raises the cap or bypasses it.
- **Per-worktree ports.** Each worktree has its own Playwright ports, derived from its path. Don't set `PLAYWRIGHT_WEB_PORT` by hand unless you need to.
- **Leave no servers behind.** Stop the servers you started. `pnpm dev:cleanup` lists every dev and test server by worktree, port, age and memory, and `--kill-orphans` stops leftovers; it never touches processes outside the repo and its worktrees.
- **Unit tests for a change set:** `pnpm test:affected`, not the full suite.
- **The local Supabase stack is shared.** Never restart it while another worktree may be using it.

## Team size by change type

| Change | Team |
|---|---|
| Read-only question | `planner` or `researcher` only |
| Small (one area, no API, database, migration, or auth change) | implementer + code-reviewer |
| Hotfix | implementer + verifier + code-reviewer |
| Feature | the full pipeline |

Add `security-reviewer` to any of these when its triggers apply. See `.github/skills/feature-kickoff/SKILL.md` for the kickoff steps.

## Split PRs by risk class

User decision 2026-12-09 (PR3 retro, `docs/features/uhp-outreach-import/retro-pr3.md`): one PR carries one risk class when splitting saves time or review overhead. Risk classes:

- UI and UX changes on existing APIs;
- a new parser or handling of an untrusted file format;
- migrations, RLS or storage policies;
- auth, middleware or service-role access;
- scheduled or batch jobs.

Split when a PR would mix a risky class with low-risk work, because review loops on the risky part then hold back the rest (PR3: every review loop came from the XLSX parser while the CSV and UI work waited about 3 hours). Keep it as one PR when the parts can't ship apart (the UI needs the new API) or the change is small enough that a split only adds CI and release runs (about 5 to 10 minutes each). The planner names the split in `plan.md`; with no planner, the parent decides. Ship the low-risk PR first when it doesn't depend on the risky one.

## Choosing the implementer

User decision 2026-12-09: pick the implementer by difficulty. The planner recommends one in `plan.md`; with no planner, the parent decides.

**`implementer` (Opus)** when the lane includes any of these:

- A new migration, RLS policy, or change to who can see or write data.
- Auth or middleware, or `createSupabaseAdminClient` access.
- A new data model, or a refactor across domains or packages.
- A new mutation or cache design (`optimistic-ui.md` classification that isn't a copy of an existing one).
- Concurrency or idempotency: crons, bulk imports, retries, staging cleanup.
- A plan that leaves design decisions open, or root-causing a failure nobody understands yet.
- A lane that `implementer-2` escalated.

**`implementer-2` (Sonnet, high thinking)** for everything else that is clearly specified and copies an existing pattern:

- UI built from the existing components (`reuse-existing-ui` standards table).
- A route, hook or query that mirrors a named existing one.
- Small-path and hotfix changes with a known cause.
- Fix rounds where the findings are mechanical (missing Zod field, naming, an import, a reviewer's exact suggested fix).
- Scripts, config and docs.

When unsure: Opus for Feature-size work, Sonnet for Small. One lane can switch: `implementer-2` stops with `Escalate to implementer: <reason>` (rules in [`implementer-2.md`](implementer-2.md)) and the parent restarts the lane on Opus with its report and commit. Log the choice, and whether it held, in the retro.

## Quota rule

- **Claude** (Team Premium seat) does all planning, implementation, testing, and release work.
- **Codex** (Standard seat, much lower limits) is for code review only. Never assign it implementation or maintenance. A parent running on Codex starts a Claude `implementer` instead of implementing, even for small changes.
- Before launching agents, call `list_profiles` and read `usage`. If the Claude 5-hour window is above about 85%, use Sonnet profiles for non-critical lanes (including `implementer-2` where the selection rule allows it) and tell the user.
- **Security review runs on Codex first** (`security-reviewer-2`, user decision 2026-12-09). When Codex reports a usage limit or a turn is flagged by its content filter ("Provider content filters" above), rerun the same round, with the same base and SHA, on the Claude Opus `security-reviewer` profile.
- If Codex is unavailable or over quota, run `code-reviewer.md` on Claude Opus (Plan mode, medium thinking). Check the Codex `usage` before each review round too: above about 95% of its 5-hour window, start the round on the Opus fallbacks directly.
- **Thinking is capped at medium** in every profile to protect quota, except `implementer-2`, which runs Sonnet at high thinking (user decision 2026-12-09). For an unusually risky PR, the parent may raise thinking for that one run; the profiles stay as set.

## Paseo profile settings

Enter these in the Paseo UI. Every system prompt is `Follow .github/agents/<profile-name>.md and the repo AGENTS.md`.

| Profile | Status | Provider | Model | Mode | Thinking | When to use (notes) |
|---|---|---|---|---|---|---|
| `planner` | **New** | claude | `claude-opus-5-5` | Plan | medium | Feature plans: returns the plan (criteria, files, risks, team); the parent saves `plan.md` |
| `implementer` | Unchanged | claude | `claude-opus-5-5` | Auto | medium | Hard or risky lanes (see Choosing the implementer); owns the listed source files; fixes review Blockers |
| `implementer-2` | **New** (2026-12-09) | claude | `claude-sonnet-5-5` | Auto | high | Well-specified, pattern-following lanes; escalates to `implementer` |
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
