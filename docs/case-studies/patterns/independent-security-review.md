# Security review as a separate agent lane

Have a reviewer that did not write the code review its security, give it the code and the threat model rather than the author's conclusions, and verify each finding against current `main`.

## What it is

An independent security review is done by a reviewer with no stake in the author's reasoning: a different person or, in this repo, a separate agent running on a different model. It receives the diff, the base it should compare against, and the threat model (who can call what, which data is sensitive). It does not receive the author's explanation of why the change is safe, because that anchors the reviewer on the author's view. Its findings are classified as **Blocker**, **Should-fix** or **Nit**, and each is checked against the current branch before anyone acts on it.

## Why it matters

Authors review their own code against their own mental model, so they miss what that model leaves out. An author focused on table policies forgets that `SECURITY DEFINER` functions bypass them; a fresh reviewer looking at the whole read surface does not. Classification keeps review rounds bounded: Blockers stop the PR, Should-fixes can move to follow-ups.

The common failure on the reviewer's side is a **stale baseline**: comparing against a `main` from before a sibling PR merged and reporting a hole that is already closed. Checking every finding against current `main` catches that without dismissing the insight behind it.

## When not to use it

Documentation-only or clearly non-security changes.

## How we apply it in this codebase

- `.github/agents/README.md` "Pipeline": `security-reviewer` is required when the diff touches auth or middleware, RLS policies, migrations, new or changed API routes, file uploads, or PII, payroll, bank or medical data.
- Codex `security-reviewer-2` goes first; Opus `security-reviewer` is the fallback when Codex hits a limit (`.github/agents/README.md` "Team").
- The parent gives the reviewer the exact base ref and candidate commit SHA for each round; the reviewer reviews `git diff <base>...<sha>` and stops to ask if either is missing (`.github/agents/security-reviewer.md`, `.github/agents/code-reviewer.md`). Giving the base explicitly is the main defense against stale baselines.
- Review gate: a PR never opens with an unresolved Blocker, and there are at most 2 rounds. After that, remaining Blockers go to the user, who may allow one narrow round that re-checks only the Blocker fix.
- Write fix briefs that name the invariant a Blocker violated, not just the one failing case.

## Seen in

- [AI knowledge access hardening, pattern 9](../2026-12-10-ai-knowledge-access-hardening/04-patterns.md#9-security-review-as-a-separate-agent-lane): Codex's Should-fixes added two missed functions and the NULL, inactive and deleted fixtures; its one Blocker was stale (already fixed on `main`) but carried the feature's key insight.
- [Unified access manager, pattern 11](../2026-12-15-unified-access-manager/04-patterns.md#11-security-review-as-a-separate-agent-lane): both independent Codex reviewers found the same two Blockers (a race in the migration's own dedupe, and writers that bypassed the RPC's lock); a second round found an offset-paging shift.

## References

- Internal: `.github/agents/README.md` (agent roles and pipeline)
- OWASP Code Review Guide: https://owasp.org/www-project-code-review-guide/
