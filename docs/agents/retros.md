# Agent Team Retrospectives

The lead agent logs one entry per released PR. The format and rules are in `.github/skills/feature-kickoff/SKILL.md`, section 7. Newest entries go first, and each entry is 15 lines or fewer. Times are wall-clock. Mark a figure as an estimate when it wasn't measured.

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
