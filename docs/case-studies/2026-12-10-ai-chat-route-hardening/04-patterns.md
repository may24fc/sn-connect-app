# 04 — Patterns

Each pattern has two parts. **In general** links to the shared
[pattern catalog](../patterns/README.md), which explains each pattern once for every study.
**In this feature** ties it to the code in #67 (ownership) and PR1 (cache removal).

---

## 1. Service role behind explicit authorization

#### In general

See the catalog: [Service role behind explicit authorization](../patterns/service-role-behind-explicit-authorization.md).

#### In this feature

- **Where:** `apps/web/src/app/api/ai/chat/route.ts:229-242` (ownership check),
  `apps/web/src/app/api/ai/suggestions/click/route.ts:30-42` (audit metadata).
- **Why it fits:** both routes took an id from the request body and handed it to a service-role write.
  The service role skips RLS, so the code is the only check, and here there was none.
- **What fails without it:** any signed-in user who passes the chat gate could write messages into a
  conversation they don't own, and the unified assistant replays those messages to the owner's model
  as history.

---

## 2. Defense-in-depth authorization

#### In general

See the catalog: [Defense-in-depth authorization](../patterns/defense-in-depth-authorization.md).

#### In this feature

- **Where:** the route check (`route.ts:229-242`) **and** RLS-scoped writes (`route.ts:365-386`,
  `:461-475`) under `ai_messages_insert_own_policy` and `ai_conversations_update_own_policy`.
- **Why it fits:** the route check is easy to lose in a refactor. The policies already existed and
  cost nothing to use.
- **What fails without it:** check-only, a later edit that moves a write above the check reopens the
  hole silently. RLS-only, a foreign id would still trigger a paid model call and stream a full
  answer before the write failed.
- **Proof that layer 2 holds by itself:** `tests/rls/ai-conversation-writes.rls.test.ts` calls the
  database directly, without the route, and is denied.

---

## 3. Fail-closed defaults

#### In general

See the catalog: [Fail-closed defaults](../patterns/fail-closed-defaults.md).

#### In this feature

- **Where:** `if (ownedError || !owned)` at `route.ts:239`. In the click route, `owned ? id : null`.
- **Why it fits:** a lookup error says nothing about ownership, so it can't be treated as a yes.
- **What fails without it:** an error branch that falls through to the write would let a database
  hiccup act as an authorization bypass.

---

## 4. Scope a semantic cache by access, or remove it

#### In general

See the catalog: [Scope semantic cache by access](../patterns/scope-semantic-cache-by-access.md).

#### In this feature

- **Where:** PR1 deleted `lookupCache`, `isCacheHitAllowed`, `cacheResponse` and the source-delete
  invalidation (`03-code-walkthrough.md` §3–§5).
- **Why removal, not scoping:** the catalog's checklist (key on trusted inputs only, scope by
  access, invalidate on every change) was costed as design B in `02-design.md`. Against it stood 14
  retained rows with no recorded reuse. The pattern's own advice applies: a cache must earn its
  complexity.
- **What fails without it:** the five gaps in `01-problem.md`, three of which cross user boundaries.

---

## 5. Red-green security tests

#### In general

See the catalog: [Red-green security tests](../patterns/red-green-security-tests.md).

#### In this feature

- **Where:** `tests/api/ai-chat-route.test.ts`: 4 of 5 failed on the old code.
  `tests/api/ai-chat-cache-removal.test.ts`: 10 of 22 failed on the integrated old code.
  `tests/api/ai-suggestion-click-route.test.ts`: 1 of 5 failed.
- **Why it fits:** "the test passes" proves nothing about a security fix unless it also failed
  before the fix.
- **Honest boundary:** the RLS tests and the real-stack specs pass on old and new code alike. They
  are *characterization* tests, which pin the behavior the fix depends on (see `05-testing.md`).

---

## 6. Split PRs by risk class

#### In general

See the catalog: [Split PRs by risk class](../patterns/split-prs-by-risk-class.md).

#### In this feature

- **Where:** #67 (auth, no migration), PR1 (route code, no migration), PR2 (migration dropping the
  cache functions, needs release gates).
- **Why it fits:** each PR gets the review its risk needs, and the migration ships last, once no code
  calls the functions it drops.
- **What it cost:** two PRs edited the same route in parallel. A hunk list kept them apart, and the
  only real conflict was in `CHANGELOG.md`.
