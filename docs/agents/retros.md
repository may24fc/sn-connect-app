# Agent Team Retrospectives

The lead agent logs one entry per released PR. The format and rules are in `.github/skills/feature-kickoff/SKILL.md`, section 7. Newest entries go first, and each entry is 15 lines or fewer. Times are wall-clock. Mark a figure as an estimate when it wasn't measured.

## 2026-12-14: RAG evaluation set and LLM judge (PR A), lead retro

- **Phase times:** about 14 h 45 min from the plan commit (13:27Z on 2026-12-13) to the release-ready head (04:10Z), with 60 commits. Run 9 alone took about 8.5 h of that, overnight (15:31Z to 00:04Z). The other phases weren't timed separately (estimates): build and calibration about 2.5 h, reviews round 1 to 3 plus fixes about 3.5 h, with runs 10 and 11 and the delta checks filling the rest.
- **Team:** Opus `implementer`, Sonnet verifier, Opus docs writer for the case study. Codex `code-reviewer` and `security-reviewer-2` ran 2 full rounds, a narrow round 3 and two delta-only checks, each on a pinned, detached copy that was deleted afterwards. No Codex credit limits were hit.
- **Spend:** about $42 in live model calls on fictional data. A $14.93 estimate stopped the planned baseline regeneration with $0 spent, against an owner cap of $12. My guess beforehand was $7–10 and ignored the recorded ~$13 cost of the previous full run, so this ships with a documented recovered-manifest baseline instead.
- **Biggest sink: run 9, about 8.5 h of wall time.** A judge call hung, 24 judge errors piled up and nothing was saved. Deadlines, checkpoints, resume and a wall clock should have been in the first build of any multi-hour, paid run. Before that, run 5 was retried without diagnosis (a blocked event loop reusing a stale socket).
- **Review tail: three rounds plus two delta checks.** Each pass found smaller items, and some fixes made new ones: a checksum added an unbounded read. The stopping point was "the rest is fail-closed or already an accepted risk". It should be named at round 3 rather than found by trying.
- **Process slips:** the lead told the implementer to un-skip the verifier's tests (an ownership error, then reversed); the implementer ran biome folder-wide while the verifier had uncommitted edits; validation was started on a SHA that changed minutes later and had to be killed.
- **Safety held:** the classifier denied a unilateral delete of non-bench local rows, and the implementer stopped again when one row did not match the approved description (64 leftover chunks). Both went back to the owner.
- **Changes proposed:** read the recorded cost of the last comparable run before quoting a price; build deadlines and checkpoints into any eval that runs for hours, before its first paid run; start validation only after the last planned fix lands.

## 2026-12-09: UHP import PR3 (#55), lead retro

Full retro: [`docs/features/uhp-outreach-import/retro-pr3.md`](../features/uhp-outreach-import/retro-pr3.md). It runs longer than 15 lines because the parent asked for a full one.

- **Phase times:** 4 h 53 min from kickoff (08:14Z) to the merge (13:07Z, `eb5ab7aa`). Contract 4, implement v1 17, verify phase B **66**, round 1 6, research 3, redesign 3, implement v2 23 (verify 36), round 2 5, user decision 3, XLSX removal 7 (verify 24), narrow re-check 8, final browser pass **87**, release 6, conflict fix and real-stack rerun 12, CI 5 (min).
- **Team:** Opus `implementer`, Sonnet verifier and releaser. Codex `code-reviewer` and `security-reviewer-2` ran rounds 1 and 2, then both ran out of credits at the narrow round, which was rerun on Opus with the same base and SHA. An Opus design check ran before implementation.
- **Implementer pick: Opus held.** It found an extra memory-growth path itself and wrote the v2 reader in 23 min. The cost was in the contract, not the lane.
- **Research to Codex: 1 agent, 3 questions, at about 09:50**, after round 1. None ran before the contract; the one question that mattered took 3 min and came about 90 min late.
- **Biggest sink: XLSX, about 115 min.** The contract put a preflight in front of `exceljs`; both reviewers found the same 4 parser-difference Blockers. A single-parser rewrite then failed on real producer files. The user dropped XLSX (CSV only). Settling the format at kickoff would have cost one research question and about 5 min of user time.
- **Other sinks:** pre-gate full spec runs (verifier on the critical path, implementer idle 78 min); a page-guard fixture crash met twice; a release report of "green" on a **CONFLICTING** PR (no PR Checks run existed), which cost a merge, a staging-scope fix and a rerun; a CRLF conversion of `CHANGELOG.md`; a shared git index cross-commit.
- **Scope:** PR3 should have been split by risk class: CSV plus UI and follow-ups, with XLSX separate.
- **Changes (made in this PR):** untrusted-format research and a scope decision before the contract, with one parser that validates and extracts (`planner.md`, kickoff); a release gate of `mergeable == MERGEABLE` plus a PR Checks run for the head SHA (`releaser.md`, kickoff §6); changed-tests-only spec runs before the gate (`verifier.md`, kickoff); shared-index and line-ending hygiene (kickoff §5, `releaser.md`, `verifier.md`); a Codex usage check before each review round (kickoff, `README.md`).
- **Proposed to the parent:** a user decision on splitting PRs by risk class, and a `chore(e2e)` fix for the page guard's multi-element arrays.

## 2026-12-09: storage key binding follow-up (#52, #54, #56, with the parent's #53), lead retro

- **Phase times:** about 116 min from kickoff (11:09Z) to the last merge (13:05Z). Reproduction of all findings 20 (estimate). #52: implement 6, review round 1 about 6, fix loop 13, round 2 about 6, PR and CI 14; merged 11:57Z. #54: implement about 15 (estimate), round 1 about 10, Should-fix loop and a rebase onto the #52 squash about 15 (estimate), round 2 about 6, CI 17; merged 12:45Z. #56: implement about 17 (estimate), round 1 about 9, fix loop about 10, red/green trigger proof and fresh local reset 5, round 2 about 8, CI 11; merged 13:05Z. PRs B and C overlapped A's release, and only one implementer ran at a time.
- **Team:** Opus `implementer` for all three PRs. Each needed one round-1 fix loop and none escalated; that was the right pick for migrations, triggers and admin-client paths. One Sonnet verifier carried every test lane. **Codex was out of credits for the whole run**, so all 12 reviews (2 rounds × 2 reviewers × 3 PRs) ran on Opus in Plan mode as the fallback, each on a clean pinned worktree. The Claude 5-hour window was at 85–89% at kickoff.
- **Research: 0 to Codex, 2 to the Sonnet Plan-mode fallback** (per-table write policies, three tables each). Both verdicts matched the runtime results. The implementer of the third PR found one more open storage policy, which the parent shipped as hotfix #53.
- **Necessary:** every round-1 security finding was real: a same-record duplicate row could still remove a shared file, and a trigger matched by position instead of the whole key. Each was proven red against the old code or policy before it went green.
- **Avoidable:**
  - **Tests that passed without reaching the guard, about 13 min over two fix loops.** Refusal cases ended early when an earlier check refused, or asserted only "some error".
  - **Reports not reaching the parent, about 30 min of delay.** The lead's reproduction reports went to its own session output, not to the parent, until the parent asked.
  - **CRLF churn, about 8 min.** `core.autocrlf=true` in the worktrees made precheck flip between pass and fail, and one CRLF-only CHANGELOG commit had to be amended before push.
  - **A force-push to an open PR branch** (#54) after a rebase, against the repo rule. The parent checked the content difference by hand before merging.
  - **A shared local DB reset ran on an earlier clearance.** A later hold from the parent arrived after it finished, and PR3's local data was wiped.
  - **A migration number clash** with the parent's hotfix (both `000006`), fixed by renumbering and a local `migration repair`, about 3 min.
- **Changes (made in this PR):** a kickoff working rule for lead coordination (report to the parent by message, update open PR branches only by merging `origin/main`, re-confirm a shared local DB clearance right before a reset), and a verifier rule that every refusal case reaches its guard and asserts which guard refused.
- **Proposed to the parent:** set `core.autocrlf=false` in `scripts/worktree/setup-env.mjs` for new worktrees.

## 2026-12-09: silent audit writes and the www applications rate limit (#47), lead retro

- **Phase times:** about 36 min from kickoff to green CI (head `88614e81`); merged as `115e8d78`. Setup and research 8, plan 2, implement ∥ verify 6, review round 1 about 5 (estimate), fix loop 1 8, review round 2 about 2 (estimate), fix loop 2 3, waiting on the user for the narrow round under 2 (estimate), round 3 and releaser and CI 5 (min). No phase took over 10 min.
- **Team:** Sonnet `implementer-2`, verifier and releaser. Codex `code-reviewer` ran 2 rounds. `security-reviewer-2` ran 2 rounds plus a narrow, user-approved round 3 and hit no limit. Each round ran in a detached worktree pinned to its candidate SHA.
- **Implementer pick: Sonnet held.** It needed no escalation across 3 commits and 2 fix loops. Every Blocker was mechanical: a PII field choice, `??` versus `||`, and moving a client into a try block. It also applied rule-stated briefs well beyond the cited lines, moving 24 `apps/web` sites onto `insertAuditRow` and fixing 5 same-pattern fallbacks. That was the right call for schema-alignment fixes.
- **Research to Codex: 3 researchers** at kickoff (web writers, `logActivity` callers, www and edge), 0 limits, 223 web write sites checked. Researcher 1 finished after the plan was written. Its `uhp-staging-sweep` precedent changed the job-row convention mid-implementation (nil UUID to a per-run UUID) for about 1 min of rework.
- **Extra narrow round:** the round-2 security Blocker (an empty audit error `code` skipped the failure branch in the reclassify ops script) came after the 2-round limit. The user approved a round 3 limited to that delta, which found no new Blocker.
- **Avoidable:**
  - **Repaired-write payload not reviewed, about 8 min.** Plan decision 6 removed names from the edge writes but missed the model's résumé-derived text in `evaluate-resume`, which both reviewers raised as a round-1 Blocker.
  - **Shared-tree test runs, about 3 min.** The verifier tested uncommitted implementer files, and `precheck --fix` touched other lanes' files, so precheck failures were misattributed.
- **Gap: edge functions had no type check anywhere.** `deno` isn't installed in the worktree, and CI has no `deno check` job. 14 functions shipped checked only by Biome and a vitest import of `_shared/audit.ts`. The parent's post-merge `deno check` found only pre-existing errors.
- **Changes (made in this PR):** two kickoff working rules: "A write you repair is a new write" and "Lanes test only committed code".
- **Proposed to the parent:** add `deno` to the worktree setup and a CI `deno check supabase/functions/**/index.ts` job, with the current pre-existing errors recorded as a baseline so that only new errors fail.

## 2026-12-09: staged-upload key validation hotfix (#50), lead retro

- **Phase times:** about 21 min from kickoff (10:46Z) to the merge (11:07Z, `8d51e1bf`). Setup 1, implement ∥ verify (local repro red, then the fix) 8, integrate and commit 1, review round 1 about 4 (estimate), Should-fix loop about 3 (estimate), narrow round 2 about 1 (estimate), PR and CI 5 (min). No phase took over 10 min, and there was no user wait. The parent did the merge.
- **Team:** Opus `implementer`, Sonnet verifier. Codex `code-reviewer` ran 2 rounds (the second re-checked only the change) and `security-reviewer-2` ran 1, each on a clean pinned worktree. Codex ran out of credits just after both rounds finished, so no Opus fallback was needed.
- **Implementer pick:** Opus was right. It was a service-role storage boundary, and the implementer also put the issuer and the resolver on one shared key format, so they can't drift.
- **Research to Codex: 2.** The path-handling question was cancelled midway, because the verifier's local repro answered it first. The key-exposure audit finished and gave the parent the production checks.
- **Necessary:** the red-first local repro. It turned a static report into a confirmed issue within about 8 min, early enough to escalate before the fix landed. Round 1 tightened the format to the issuer's exact UUID version and made the tests build their keys with the issuer.
- **Avoidable:**
  - **Disclosure, about 1 min plus exposure.** The first PR body listed attack inputs and out-of-scope findings for a public repo, and the classifier denied it. One commit message had already published an example.
  - **A relay gap.** My chat summaries never reached the parent agent, which had to ask for the findings in full.
  - **A partial researcher run.** Spent on a question the repro was about to answer.
  - **Graphify use.** Two Codex agents ran Graphify despite their read-only rules (ignored cache only).
- **Changes (made in this PR):** kickoff §6 now limits security-fix disclosure in a public repo, and §5 says a lead sends its reports to its parent with `send_agent_prompt`.
- **Proposed to the parent:** for a reported exploit, start the local repro before the mechanism research, and send research only for what the repro can't answer.

## 2026-12-09: audit_logs insert policy (#45), lead retro

- **Phase times:** about 36 min from kickoff to green CI (`a33088b0`). The parent then did the production push and the merge (`97a9b232`); that wait wasn't measured. Research 6, plan 1, implement ∥ verify 4 (including the pre-migration red run), code review round 1 about 2 (estimate), research-gap pass and test fixes 6, security round 1 about 2 (estimate), fix loop 3, narrow security round 2 about 2 (estimate), PR 1, CI 4 (min). No phase took over 10 min, and there was no user wait.
- **Team:** Opus `implementer`, Sonnet verifier. Codex `code-reviewer` ran 1 round; `security-reviewer-2` ran 2 rounds and hit no limit. Each reviewer worked in a detached worktree pinned to the candidate SHA, deleted after its round.
- **Implementer pick:** Opus by the rule (RLS and a migration). But the plan pinned the exact SQL, so the lane was mechanical (4 min, no judgement calls), and `implementer-2` would likely have done. The hard decisions (actor pin, time window, revokes, the BYPASSRLS check on the definer owner) were made by the lead before handoff.
- **Research to Codex: 8 researchers** (4 at kickoff, 4 for the gap), 0 limits, about 240 write sites traced.
  - It paid off: zero call sites needed to move.
  - It surfaced FORCE RLS plus the definer-owned writers, which I settled with one inline catalog query (`rolbypassrls = t`), and the default `TRUNCATE` grant.
  - It found 4 pre-existing silent audit losses and a probable fail-open rate limit, all listed in the PR.
- **Avoidable:**
  - **A research gap, about 7 min.** I built the researchers' file lists from a grep for `audit_logs`. That missed the 199 `logActivity` calls in 119 files, and code review round 1 caught it.
  - **A false verifier claim, about 2 min.** A `performed_by` null assertion was reported but never written. Security review caught it.
- **Necessary:** security round 1. It tightened the future-dated upper bound and added `lock_timeout` for the production push.
- **Changes (made in this PR):**
  - Kickoff working rules: impact research covers writers through shared helpers, and a policy change is proven red, then green.
  - `verifier.md` step 9: every claim in a report maps to an assertion in the committed diff.
- **Proposed to the parent:** when the plan pins the exact SQL, allow `implementer-2` for an RLS or migration lane.

## 2026-12-09: UHP import PR4 (#42), lead retro

- **Phase times:** about 41 min from start to merge (`ab3885a6`). Design and §14 contract about 5 (estimate), implement ∥ verify 7, review round 1 4, fix loop 1 4, review round 2 2, fix loop 2 4, narrow re-check 1, releaser and CI 7, waiting for the merge 4 (min). No phase took over 10 min, and there was no user wait.
- **Team:** Opus `implementer`, Sonnet verifier and releaser, Codex code-reviewer and `security-reviewer-2` (Codex first, no limit hit), with each reviewer on its own clean worktree pinned to the candidate SHA.
- **Implementer pick:** Opus was right, but only just. The first commit followed a fully specified interface and is Sonnet `implementer-2` work. The fix loops needed judgement: offset-paging semantics, per-folder budgets versus a global deadline, and where to keep a forge-proof cursor. Rule of thumb: Sonnet for a fully specified S change; Opus when a privileged deletion job also carries concurrency or time-budget logic.
- **Research to Codex: 0.** The rule arrived mid-PR (during the round-2 fixes), and every lookup was a single known file: the staging helpers, the cron routes, and the `audit_logs` policy line. The rule allows those inline.
- **Avoidable:**
  - **Cursor in `audit_logs`, about 7 min** (round 2 plus fix loop 2). In round 1 I chose it without checking its insert policy (`WITH CHECK (true)`), and both reviewers flagged it as forgeable.
  - **An incomplete batch-job contract, about 6 min** (fix loop 1 and part of loop 2). §14 left out progress across runs, timeouts on every call, and per-user work caps. I caught the coarse time gap in my own review, and the reviewers found the rest.
  - **A secret literal in tests, about 1 min,** caught before review. #39's credential check now covers it.
  - **Process slip:** I wrote rule notes to the parent's memory directory, and the parent had to merge duplicates. Durable rules go in repo docs or the report.
- **Necessary:** both review rounds. They caught 4 real Blockers (starvation, an unbounded deadline, a forgeable cursor, a slow folder pinning the cursor), all fixed with no migration.
- **Changes (made in this PR):** `planner.md` step 3 now carries a batch-job contract checklist and the rule that privileged-job state goes only where the service role alone can write.
- **Proposed to the parent:** harden `audit_logs_insert_policy` (pre-existing: any authenticated user can insert audit rows).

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
