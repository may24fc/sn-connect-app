# UHP import PR3 (#55): full retrospective

**PR:** #55 `feat(uhp): import outreach contacts from csv`, squash-merged as `eb5ab7aa` at 13:07:20Z on 2026-12-09 (head `585ae0e1`).

**Scope as shipped:** CSV import (`POST /api/uhp/clients/import/parse-sheet` plus a Spreadsheet tab) and PR2 follow-ups 1-3. **XLSX was planned, built twice, and dropped by the user's decision** (plan.md §13.8).

**Elapsed:** 4 h 53 min from the lead's kickoff (08:14Z) to the merge. A previous lead had worked on PR3 before 08:13Z and was closed; its time is not counted here.

**Sources:** commit times (`TZ=UTC git log`), the PR and CI run timestamps (`gh`), and the lead's own launch and notification times. "est." marks times with no git or CI anchor.

## 1. Timeline

| # | Phase | Start | End | Wall-clock | Notes |
|---|---|---|---|---|---|
| 1 | Kickoff reading and the §13 contract | 08:14 | 08:18 (`11a6ff55`) | 4 | This step also carried the PR2 retro and release records. |
| 2 | Security design check (Opus) | 08:19 | ~08:21 | 2 | It found 2 Blockers in the design: memory growth in `exceljs` and zip differences. §13.6 was committed at 08:22. |
| 3 | Implement v1 (`exceljs` plus preflight caps) | 08:19 | 08:36 (`ec482f40`, `e077cdaa`) | 17 | |
| 4 | Verify phase A (tests from the contract) | 08:19 | ~08:33 | 14 | Ran in parallel with step 3. |
| 5 | Verify phase B (run, fix, commit) | 08:37 | 09:43 (`52e22817`) | **66** | A cold ui-mocked run took 16 min, then a 6.6-min retry. There was also a real-stack locator fix and a `biome --write` across `tests/` that had to be reverted. |
| 6 | Review round 1 (Codex code and Codex security) | 09:44 | ~09:50 | 6 | Both found the **same 4 Blockers**, all parser differences. |
| 7 | Research: what `exceljs` actually reads (Codex) | ~09:50 | ~09:53 | 3 | 1 agent, 3 questions |
| 8 | Redesign (§13.7) and the parent's guardrails | 09:53 | 09:56 (`c9082f26`, `35b2f9c3`) | 3 | |
| 9 | Implement v2 (our own bounded reader) | 09:54 | 10:17 (`15169119`) | 23 | |
| 10 | Verify v2 | 09:54 | 10:30 (`bc566ec4`) | 36 | |
| 11 | Review round 2 (Codex) | 10:32 | ~10:37 | 5 | 3 new Blockers in the reader, plus 1 Blocker in existing staging code |
| 12 | Escalation and user decision | ~10:37 | 10:39 (`c6aca013`) | ~3 | The user chose to drop XLSX. |
| 13 | Remove XLSX, plus Should-fixes | 10:39 | 10:46 (`4f38fd3f`) | 7 | Verify ran until 11:03 (`4bb404e1`), 24 min. |
| 14 | Narrow re-check | 11:03 | ~11:11 | 8 | **The Codex lanes failed at once ("out of credits").** The same round was rerun on Opus: no Blockers, 2 Should-fixes. |
| 15 | Post-review fixes | ~11:10 | 11:12 (`fb15824f`) | ~3 | |
| 16 | The single full browser pass | 11:13 | 12:40 (`95a63383`) | **87** | |
| 17 | Tracker entry and credential scan | 12:40 | 12:42 | 2 | |
| 18 | Releaser | 12:42 | ~12:48 | ~6 | PR opened at 12:43:19. The releaser reported "all green", but the PR was **CONFLICTING**. |
| 19 | Conflict found, merge `main`, `uhp` scope fix, real-stack rerun | ~12:48 | 13:00 (`e24c0f57`, `131067fd`, `585ae0e1`) | 12 | |
| 20 | CI on the new head and a local `build:web` | 13:01 | 13:06 | 5 | PR Checks ran 13:01:08-13:01:50; CI/CD ran 13:01:08-13:04:31. |
| 21 | Release report, then the parent's review and merge | 13:06 | 13:07 | 1 | |

**Agent time to merge** (in minutes; active time versus idle or waiting):

| Agent | Active | Idle or waiting | Notes |
|---|---|---|---|
| Implementer (Opus 5.5, medium) | ~52 (17 + 23 + 7 + 3 + 2) | ~240 | The longest wait was 08:36-09:54 (78 min), behind verify phase B and review round 1. |
| Verifier (Sonnet 5.5, medium) | ~232 (14 + 66 + 36 + 24 + 87 + 5) | ~30 | It was on the critical path for most of the PR. |
| Codex code reviewer | ~11 (rounds 1 and 2) | | It failed on credits at the narrow round. |
| Codex security reviewer | ~11 (rounds 1 and 2) | | It failed on credits at the narrow round. |
| Opus design check | ~2 | | |
| Opus narrow re-checks (×2) | ~8 each | | |
| Codex researcher | ~3 | | |
| Releaser (Sonnet) | ~6 | | |
| Waiting on the user | ~3 | | The XLSX decision. Parent coordination took a further ~5 min: the DB reset hold and the merge. |

**Rework loops: 12**
1. The design check led to contract changes (§13.6), which reached the implementer within 3 minutes of its start. This was cheap.
2. Round 1 led to the reader rewrite (§13.7).
3. Round 2 led to the XLSX removal.
4. The narrow re-check led to the post-review client fixes.
5. 5 test-side bugs in verify v1.
6. 5 test-side bugs in verify v2.
7. The page guard crashed on multi-element `allowedResponses` and `allowedConsoleErrors` arrays. This happened **twice**: once in phase B and once in the final pass.
8. The verifier deleted its own desktop audit screenshots, so desktop was rerun.
9. A ui-mocked run was killed by an unrelated `/api/hub-usage/heartbeat` 500 and the agent's own 590 s timeout, so it was rerun.
10. The PR conflicted with `main`, which meant a merge, the scope fix, a real-stack rerun and a CI rerun.
11. The Codex outage meant the same round was rerun on Opus.
12. Directory-wide format runs: the verifier formatted about 200 files under `tests/`, and the implementer formatted 8 UHP files. Both reverted them.

## 2. Root causes of the biggest time sinks

### A. XLSX: a second parser behind a preflight, then a custom reader, then the drop (about 115 min)
**Cost:**
- Building the v1 preflight: about 10 of 17 min.
- The XLSX part of verify phase B: about 20 min (est.).
- The round-1 loop: 46 min.
- Round 2: 5 min.
- The escalation: 3 min.
- The removal: 7 min of implementation plus 24 min of verification.
- Part of the final pass.

**What happened:**
- plan.md §1.5 and the PR3 contract (written by the lead) picked `exceljs` because it was already in the repo. A kickoff rule backed that choice: "prefer an existing spreadsheet dependency".
- The security design check asked about zip bombs and XXE (external entities), and found three `exceljs` paths where memory grows far beyond the file size. The lead answered with **more caps in front of `exceljs`**.
- Round 1 then showed that the caps read the file differently from `exceljs`. The two disagreed on attribute quoting, Unicode names, defined names and repeated sheets.
- The single-parser rewrite closed all of those, but round 2 found that the hand-written reader rejected normal LibreOffice and Open XML SDK files and could still be pushed into heavy CPU work.

**Was `exceljs` on untrusted input checked for parser-differential risk before implementation?** **No.** It was checked for zip bombs and XXE only.

**When it could have been caught, and by whom:**
- **At the contract, by the lead, at 08:17.** One Codex question, "what does `exceljs` 4.4.0 actually read: which parts and elements grow memory, and which zip reader does it use?", took 3 min when it was finally asked at 09:50. Asked at 08:17, it would have shown that a preflight can't mirror the library. It would also have turned the CSV-versus-XLSX scope into a **user decision at kickoff**, instead of a discovery after two review rounds.
- **At the design check, by the lead, at 08:21.** Three memory-growth paths was the signal that the list had no end. That was the moment to redesign, not to add caps.

**What the plan should have said:**
- "Untrusted binary or container formats are read by one parser that both validates and extracts."
- "Settle the producer envelope first: what Excel, LibreOffice and Google Sheets actually emit."
- "If the format adds a new class of security risk, ask the user whether a simpler format (CSV) is enough, and state the cost."

### B. The single full browser pass (87 min, about 45 avoidable)
**What happened:**
- One ui-mocked full run was killed by an unrelated heartbeat 500 and the agent's own 590 s command timeout.
- The page guard crashed again on multi-element `test.use` arrays. This was the same fault as in phase B, and it wasn't fixed at its source.
- The verifier deleted its own desktop screenshots, so desktop was rerun.
- The verifier's audit used up the local 20-per-hour `bulkImports` budget, so 4 error states had to be stubbed.

**When it could have been caught:** at phase B (09:00-09:40), by the verifier or the lead. The array crash was already known then, and fixing the fixture would have removed the repeat.

**Rule:**
- Fix a test-infrastructure fault at its source the first time it costs a run.
- Long Playwright runs go in the background, not under a short command timeout.
- Audit scripts write screenshots to a fresh directory and never clear an earlier one.

### C. Verify phase B on the critical path (66 min, about 40 avoidable)
**What happened:**
- The reviews waited for full spec runs, which were slow because of cold compiles.
- The implementer sat idle for 78 min.
- In round 2, running only the changed tests (`--grep`) took 12 min.

**When it could have been caught:** at kickoff, by the lead. The PR2 retro rule "one full browser pass after reviews" was followed for the manual audit, but not for the spec runs.

### D. The release miss: the PR was "green" but CONFLICTING (about 15 min, plus a near-miss)
**What happened:**
- The releaser reported all checks green. Only GitGuardian and Vercel had run.
- GitHub doesn't run `pull_request` workflows on a PR that can't merge, so PR Checks (title, changelog, code quality, unit tests) never ran.
- `main` had moved 16 commits during PR3, including PR4's staging scope and the staging-key hotfixes.
- The lead caught it only by checking `gh pr checks` and the `mergeable` field before reporting.
- After the merge, a compatibility gap appeared: the CSV upload didn't use the `uhp` scope, so an abandoned file would never have been swept. That needed a fix and a real-stack rerun.

**Rule:** the release report requires `mergeable == MERGEABLE` and a PR Checks run for the head SHA. "Green" means that run passed, not just the checks that happened to appear.

### Smaller costs
- **CRLF:** the releaser's CHANGELOG commit converted the file to CRLF line endings. All 287 lines changed, which turned a one-line merge into a conflict over the whole file. Fixed in the merge commit.
- **Codex outage:** both Codex lanes failed at once at 11:03 ("workspace out of credits"; the 5-hour window was at 100%). The documented fallback (the same round on Opus) worked, and it cost about 2 min. Claude was at 81% of its own window at the time, so a longer outage would have put both providers under pressure.
- **Shared git index:** the implementer's commit picked up the verifier's staged `git rm`. There was no harm this time, but lanes in one worktree share one index.
- **Process drift:** the lead briefed the releaser from the kickoff-time rules (Biome by hand). `main` had already moved to `pnpm precheck` (#40).

## 3. Scope

- **Should PR3 have been split?** **Yes:**
  - **PR3a:** CSV, the Spreadsheet tab and the follow-ups. Same UI, a parser that already existed, no zip or XML. It would very likely have passed in one review round, and could have been ready for release around 09:45 (est.).
  - **XLSX:** a separate decision.
- **Was the contract too large?** Not in lines, but in **risk classes**: one PR combined a UI extension, follow-up UX fixes and a new untrusted-format parser. Both review loops came from the parser.
- **The decision to drop XLSX:** at 10:39 the user chose CSV only and stopped XLSX entirely. **Settling it at kickoff** would have cost one 3-min research question and about 5 min of user time, batched with the kickoff report. It would have saved about 115 min (sink A), roughly 40% of the PR's elapsed time.

## 4. Process checks

- **Research sent to Codex:** **1 agent with 3 questions, at about 09:50**, after round 1. None were sent before the contract. The "research goes to Codex" rule arrived at 08:38, after the contract was written. The one question that mattered was asked about 90 min too late.
- **Implementer:** `implementer` (Claude Opus 5.5, medium), the right pick by the README's rule (new parser design, security-sensitive). It:
  - found an extra memory-growth path itself (a merge count that grows with the square of the merges);
  - wrote a strict zip walk and XML reader in 23 min;
  - flagged ambiguities instead of guessing.

  Its first version built a flawed contract faithfully, so the cost came from upstream.
- **Could research or the plan have found the review findings earlier?**
  - **All 4 round-1 Blockers:** yes. Research question A had the answer.
  - **Round 2's compatibility Blockers** (data descriptors, leading `/` targets): yes. A producer-envelope question plus real export fixtures would have shown them. The contract's own over-strict rules caused them.
  - **The CSV row-matrix Should-fix:** yes, from the plan. The contract reused `parseCsv`, which builds every row.
  - **The UI Should-fixes** (uncertain-save heading, retryable versus rejected, refresh ordering): no. Review found these as intended.
- **Idle waits between lanes:**
  - the implementer waited 78 min for verify and round 1, which was avoidable through C;
  - the reviewers waited about 40 min between rounds (expected);
  - the user waited about 3 min.
  - There was **no wait on the user at the gate.**

## 5. Changes

**Applied in this `docs(agents)` PR:**

| # | Change | Where | Saves |
|---|---|---|---|
| 1 | **Untrusted formats get research and a scope decision before the contract.** Ask a Codex question on the library's actual read surface and the formats real producers emit. The plan states "one parser validates and extracts". If the format adds a new security-risk class, put the simpler-format option to the user at kickoff, with its cost. | `planner.md` step 3, kickoff working rules | ~115 min (A) |
| 2 | **Release gate:** `mergeable == MERGEABLE` and a completed PR Checks run for the head SHA, both stated in the release report. If the PR conflicts, merge `main` and re-validate the paths it touched. | `releaser.md` step 2, kickoff §6 | ~15 min, plus a false-green report (D) |
| 3 | **Before the review gate, spec runs use `--grep` on the changed tests only.** Full spec runs happen once, in the post-gate browser pass. | `verifier.md`, kickoff working rules | ~40 min (C) |
| 4 | **Edit hygiene in a shared worktree:** keep each file's line endings, check `git diff --numstat` matches what you changed, format only your own files, and never stage files you don't own. | `releaser.md`, `verifier.md`, kickoff §5 | ~10 min, plus a whole-file conflict |
| 5 | **Check Codex usage before each review round.** If Codex's 5-hour window is above about 95%, start that round on the Opus fallback straight away. If a test-infrastructure fault costs a run, fix it at its source before the next run. | kickoff quota rule and §5 | ~2 min here; more under a longer outage (B) |

**Needs a user decision or a separate PR (not applied):**
- **Split PRs by risk class** (user decision): a new untrusted-format parser ships in its own PR, separate from UI and follow-up work. It means more PRs, at about 15 min of release overhead each.
- **The page guard fixture** (a separate `chore(e2e)` PR): `e2e/fixtures` crashes when `test.use` gets a multi-element `allowedResponses` or `allowedConsoleErrors` array ("`.some` is not a function"). It cost two runs in PR3. Code change; not in this docs PR.
