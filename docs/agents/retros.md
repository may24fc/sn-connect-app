# Agent Team Retrospectives

The lead agent logs one entry per released PR. The format and rules are in `.github/skills/feature-kickoff/SKILL.md`, section 7. Newest entries go first, and each entry is 15 lines or fewer. Times are wall-clock. Mark a figure as an estimate when it wasn't measured.

## 2026-12-09: UHP import PR2 (#38), lead retro

- **Phase times:** 170.9 min from start to shipped (05:07 to 07:58Z). Contract 4.4, implement 15.5 (verify phase A ran alongside), verify phase B 36.7, audit fix 2.7, code review round 1 8.4, fix loop round 1 17.5, round 2 2.6, Blocker 3 loops (rounds 3 and 4, 3 fixes) 10.4, verify phase C 31.7 (ran alongside the rounds), post-review UI fixes 36.9, releaser 6.6 (CI 3.1), parent merge and verify 8.1 (min).
- **Necessary:** phase B's focus-loss a11y bug; code review round 1's 3 real Blockers (Confirm/Undo race, stale name-match confirmation, silently switching update target); phase C's 390px off-screen result panel.
- **Avoidable:**
  - **Blocker 3 needed 4 rounds, about 11 min.** Each fix brief named only one case: first the target vanishing, then an edit during a re-check, then an explicit Skip. A brief that stated the invariant ("an edit or re-check never silently changes an explicit choice") would have covered all of them at once.
  - **The scroll regression, 11.0 min.** My brief told the implementer to "scroll into view", and `scrollIntoView` also scrolled the dialog frame.
  - **Rebuilds as HEAD moved, about 8 min (estimate).** The verifier was rebuilt against 3 different HEADs in phase C, because it started before the review gate closed.
  - **Dirty shared worktree, 3.7 min.** Code review round 1 stopped on uncommitted changes. A pinned, clean review worktree was then added.
  - **Unrequested commit mid-run, about 5 min (estimate).** The implementer's `851aca87` landed during phase B and forced a rerun.
- **Changes:**
  1. Fix briefs state the invariant and ask the implementer to list every path (edit, re-check, commit refusal); they don't name an API.
  2. Run the full browser pass once after the review gate closes, with unit tests in between, and audit every result state at 390px in the first pass.
  3. Give reviewers a pinned, clean worktree at launch (kickoff skill).

## 2026-12-09: UHP import PR0 (#36), lead retro

- **Phase times:** 56.0 min from start to shipped, 104 min from approval. Setup 2.0, implement 3.7, verify 18.5, merge main and re-validate 6.9, reviews 2.6, fix loop 6.1, review round 2 0.6, releaser 7.9, CI loop about 7.4, merge 0.8, verify-production 3.4 (min).
- **Avoidable:**
  - **Queued 48.3 min behind PR1's review gate.** The shared helper ended up identical, and the duplicate resolved in one merge. The queueing came from the user's "PR0 after PR1" ordering.
  - **CI test timeouts, about 7.4 min.** Route tests parsed real multipart bodies, and 9 of 55 hit timeouts in CI. Fixed in #36 with prebuilt `formData()` mocks.
  - **Releaser order, 3.3 min.** It ran the local build before opening the PR, so CI started late. It also ran a linked dry run on a PR with no migrations.
  - **Verify rework, about 3 min (estimate):** a locator fix, a cleanup fix and a cold-compile login timeout.
  - **CHANGELOG "Blocker", 1 min or less.** The reviewer's rubric doesn't know the releaser owns the changelog.
- **Necessary:** the fix loop. It fixed a real bug in the race script and filled an e2e gap (5 of 8 write handlers covered).
- **Changes:**
  - At kickoff, say when two PRs are independent and ask whether they can run in parallel (accepted).
  - Warm `/login` before the first real-stack run (accepted, follow-up after PR2).
  - In PR2, the releaser opens the PR before the local build and skips the dry run when there's no migration.

## 2026-12-09: UHP import PR1 (#34), lead retro

- **Phase times:** 72.5 min from start to shipped. Contract 3.9, implement 9.1, verify 17.4, review round 1 3.8, fix loop 1 13.6, review round 2 1.9, fix loop 2 4.3, narrow round 3 1.0, releaser 5.6, blocked 7.5, production steps 1.2, verify-production 8.7 (min; verify-production is mostly waiting for the deployment).
- **Necessary:** every review round and fix loop. Round 1 found 3 real Blockers, round 2 found 1, and round 3 confirmed the fix.
- **Avoidable:**
  - **Cold-compile login timeouts:** about 3.5 min in verify, plus about 4 min (estimate) in fix loop 1 from a fake that didn't match the RPC's shape and a second cold compile.
  - **Blocked on user, 7.5 min.** GitGuardian was red by 04:06, but the formal question came at 04:17, and the user answered in 19 s. It could have been asked at the first report, saving about 6 min. A `supabase login` request was a misdiagnosis.
  - **Credential literal:** the alert came from a literal committed in `c36cd6a8`.
  - **Dry run 403:** missing worktree link files cost about 1 min, off the critical path.
- **Process slip:** narrow round 3 ran before the user's approval arrived. Never start a step that is waiting on user approval before the approval arrives.
- **Changes:**
  - Ask user-only questions at once, batched, with AskUserQuestion (accepted).
  - Add a pre-push credential-literal check (accepted, the parent builds it after PR2).
  - Copy `supabase/.temp` into worktrees: rejected. Worktrees stay unlinked from production, and production steps run from the top-level session.

## 2026-12-09: first day of the agent team (#25–#36, parent retro)

- **Scope:** UHP Email column (#25), workflow and agent-team setup (#26–#33), UI guard (#35), UHP import PR1 (#34) and PR0 (#36).
- **Avoidable costs:**
  - **E2E on every PR:** about 22 min per PR. Fixed: moved to post-merge (#28); PR checks now take about 4 min.
  - **Out-of-memory failures:** `next build` and `tsc` ran out of heap and needed reruns. Fixed: 4 GB heap (#28, #30).
  - **PR title rules:** failed twice (uppercase subject, `ci` type) and needed reruns. Fixed: rules documented in the kickoff skill (#29).
  - **Graphify cache dirtying worktrees:** reviewers stopped on a dirty tree. Fixed: cache untracked (#30).
  - **Plan-mode agents:** calling `ExitPlanMode` made the agent show as an error. Fixed: no-ExitPlanMode rule (#31).
  - **Production steps attempted from agent sessions:** blocked, and reported as a false "run `supabase login`" blocker. Fixed: production steps run from the top-level session (skill section 6).
  - **GitGuardian:** a local default password in a test SQL file caused two findings and a user decision. Fixed: no credential literals rule (skill section 6).
  - **PR0 unit tests:** took 90 s in CI from parsing real multipart bodies. Fixed in #36: the tests now use a prebuilt form, 2.6 s.
- **Necessary costs:**
  - PR1's third review round caught a real race: a child row could be saved onto a client just archived by undo.
  - The security review found the undo and batch-ID ownership gaps.
- **Open:** per-phase timings weren't captured today. From the next release on, the lead records them as in section 7, step 1.
