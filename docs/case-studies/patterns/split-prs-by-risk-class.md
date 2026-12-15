# Split PRs by risk class

Ship one risk class or one attack surface per pull request when splitting saves review time, so review loops on the risky part do not hold back the rest.

## What it is

A **risk class** is a kind of change that needs its own kind of review: UI on existing APIs, a parser for untrusted input, migrations and policies, auth and privileged access, scheduled jobs. Within security work, the same idea applies to **attack surfaces**: independent mechanisms such as function grants and table policies. Splitting means each pull request carries one of these, so each review looks at one subject and each PR can be reverted on its own.

## Why it matters

Review time is dominated by the riskiest part of a PR. When a parser and a UI tweak share a PR, every review round on the parser delays the UI, even though the UI was ready hours earlier. Smaller, single-subject PRs also get sharper reviews: a reviewer focused on policies does not skim past a grant change buried in UI code. For urgent security fixes, splitting lets the most urgent hole close first.

The cost is coordination. Each PR's tests run in CI against `main`, so a PR must not include tests that depend on a sibling PR's migration, and a shared local database may need the sibling's migration applied temporarily.

## When not to use it

- The parts cannot ship apart (the UI needs the new API).
- The change is small enough that a second PR only adds CI and release runs, about 5 to 10 minutes each.

## How we apply it in this codebase

- `.github/agents/README.md` "Split PRs by risk class" is the rule (user decision 2026-12-09). It lists the five risk classes and when to keep parts together.
- The planner names the split, which PR ships first and why, in `plan.md` (`.github/agents/planner.md`, step 4); with no planner, the parent decides.
- Ship the low-risk PR first when it does not depend on the risky one.
- Build parallel PRs in separate worktrees (`AGENTS.md` "Worktrees and Feature Kickoff").
- Migrations merge to production before the code that depends on them (`.github/agents/README.md` "Pipeline"), which often fixes the order of a split for you.
- Keep cross-PR tests out until both PRs are on `main`; add them in the later PR.

## Seen in

- [AI knowledge access hardening, pattern 8](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#8-split-parallel-prs-by-attack-surface): function grants (#62) and table and storage policies (#63) shipped as separate PRs, split by urgency and surface; #63 had to drop a test that depended on #62.
- [UHP outreach contact import, pattern 13](../2026-12-09-uhp-outreach-contact-import/04-patterns.md#13-split-prs-by-risk-class): seven PRs by risk class; the one that mixed a parser with UI work kept the UI waiting about 3 hours, which produced the rule.
- [Unified access manager, pattern 12](../2026-12-15-unified-access-manager/04-patterns.md#12-split-prs-by-risk-class): PR1 (migration, RPC, concurrency) takes the heavier review; PR2 (adapters over existing APIs) needs only a code review.

## References

- Internal: `.github/agents/README.md` "Split PRs by risk class"
