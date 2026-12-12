# Unified AI Chat Optimization

## Current Status

One page now replaces the duplicate entry points and separate histories, backed by durable mixed-source threads. The 2026-12-07 navigation work removes a redundant page auth lookup, starts independent history reads together, and gives immediate route-loading feedback. Local server latency measurements are inconclusive, so no server speedup is claimed.

## Relevant Code Map

- [AppShell](../../../apps/web/src/components/layout/AppShell.tsx): current header launcher and conversation orchestration.
- [Shared AIChatbot](../../../packages/ui/src/components/AIChatbot.tsx): existing chat controls and presentation.
- [Unified chat route](../../../apps/web/src/app/api/ai/unified-chat/route.ts): knowledge retrieval, approved Google Doc passages with source access checks, and conversation storage. It replaced the general chat route (`/api/ai/chat`) and the BSB chat route (`/api/bsb/chat`), both deleted in PR6 of the unified RAG assistant.
- [Reflection chat route](../../../apps/web/src/app/api/performance/insights/chat/route.ts): reflection snapshot, pseudonymization, and owner-scoped history.
- [Reflection panel](../../../apps/web/src/components/performance/insights/ReflectionInsightsPanel.tsx): separate reflection chat UI.
- [AI Knowledge manager](../../../packages/ui/src/components/ai-knowledge/AIKnowledgeManager.tsx): separate embedded playground.
- [AI chat page](../../../apps/web/src/app/(app)/ai-chat/page.tsx) and [loading shell](../../../apps/web/src/app/(app)/ai-chat/loading.tsx): page navigation and loading feedback.
- [AI chat client](../../../apps/web/src/app/(app)/ai-chat/UnifiedAIChat.tsx): history state and role-specific AI Knowledge link.
- [Unified conversation list](../../../apps/web/src/app/api/ai/unified-chat/conversations/route.ts): concurrent history reads.
- [Real-stack unified chat spec](../../../e2e/integration/unified-ai-chat.spec.ts): role denial and history behavior.

## UI Reference Review

- Current app: the header Sparkles control opens a drawer, while AI Knowledge and 5% Reflections expose other chat controls. Their histories are separate. Source inspection confirms this; browser verification of the replacement is pending.
- [Microsoft Copilot source controls](https://support.microsoft.com/en-us/microsoft-365-copilot/control-review-sources-copilot-chat) document a visible way to inspect and manage answer sources. Applied here as a source label and citation list. Acceptance: each answer shows its source context and citations where supplied.
- [Microsoft Copilot answer context](https://support.microsoft.com/en-us/microsoft-365-copilot/what-information-does-copilot-use-to-answer-my-prompt) documents permission-aware context. Applied here as server-checked source access. Acceptance: wrong-role requests and revoked Google Doc access cannot surface protected source text.
- [Notion AI FAQ](https://www.notion.com/help/notion-ai-faqs) describes one assistant that works with multiple authorized information sources. Applied here as one star destination and a combined conversation list. Acceptance: users can switch between existing conversations and ask across their authorized sources from the same page.

## Visual Guide

```mermaid
flowchart TD
  Star[Header star] --> Page[One AI chat page and conversation list]
  Page --> Router[Authenticated context router]
  Router --> Knowledge[Role-filtered knowledge]
  Router --> BSB[Approved BSB passages and Google checks]
  Router --> Reflection[Admin-gated reflection snapshot and pseudonymization]
  Page --> Thread[Owner-scoped unified thread]
  Thread --> Recheck[Recheck approved-note access on history load]
  Recheck --> Page
  Knowledge --> Page
  BSB --> Page
  Reflection --> Page
```

## Entries

### Star navigation and history loading

- **Status:** Implemented
- **Problem/evidence:** Opening the star destination appeared slow, and the history route awaited three independent reads in sequence. The page also repeated an auth lookup after the shared app layout had verified and bootstrapped the user.
- **Solution:** Show a shared-component loading shell during route navigation, let the app layout supply page auth, and fetch knowledge, reflection, and unified-thread histories concurrently. The chatbot and API role gates remain active. An AI Knowledge link beside New conversation opens the role's existing source-management route.
- **Code paths:** AI chat page, loading shell, AI chat client, and unified conversation list above.
- **Validation:** Web typecheck and production build passed; 11/11 unified route tests and 6/6 local production-build real-stack Playwright tests passed. A separate real-stack browser check passed for super-admin at 1440px and 390px and employee page/API denial, with no page errors. Screenshots were reviewed. A dev-server mock UI run failed before the changed assertion because its pre-hydration star click did not navigate; the focused local production-build browser check covered the resulting UI.
- **Interpretation:** The server benchmark did not show a reliable speedup. A separate browser trace measured shell visibility at 145–379 ms after the star click (four local samples, no comparable before trace); treat that as an after-only observation.

#### Measurements

2026-12-07; before and after based on `6217d474` with uncommitted changes for the after run; local Supabase, local Next production build on port 3101, super-admin sample account, 30 samples and 3 warmups per target. All 30 requests per target returned 200. Same machine and targets. Values are total request time in ms.

| Target | Before p50 | After p50 | Delta p50 | Before p95 | After p95 | Delta p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `/ai-chat` | 103.8 | 106.9 | +3.1 | 184.3 | 208.5 | +24.2 |
| `/api/ai/unified-chat/conversations` | 92.1 | 96.9 | +4.8 | 148.3 | 147.4 | -0.9 |
| `/super-admin/dashboard` (control) | 101.4 | 114.3 | +12.9 | 178.1 | 228.9 | +50.9 |

The control route drifted by more than the changed routes, so these server deltas cannot establish a speedup or regression. Raw runs: `perf-results/unified-ai-chat/2026-12-07T02-32-46-634Z-before.json` and `perf-results/unified-ai-chat/2026-12-07T03-05-42-546Z-after-page.json` (local, ignored by Git). Resume with the same `pnpm performance:latency --feature unified-ai-chat --targets '/ai-chat,/api/ai/unified-chat/conversations,/super-admin/dashboard' --label <label> --base-url http://localhost:3101` command if users still report slow opening.

### Single entry point and combined history

- **Status:** Implemented
- **Problem/evidence:** The AppShell drawer, AI Knowledge playground, and Reflection insights panel offered overlapping chat controls; standard and reflection histories were separate.
- **Solution:** Chat launchers route to one star-linked page. The list shows the owner's unified threads plus legacy knowledge and reflection conversations not yet folded into a thread. A linked conversation is reachable only through its thread, so nothing is listed twice. The temporary flag defaults to super-admin-only access.
- **Code paths:** [AI chat page](../../../apps/web/src/app/(app)/ai-chat/UnifiedAIChat.tsx), [conversation list](../../../apps/web/src/app/api/ai/unified-chat/conversations/route.ts), [thread history, rename, delete](../../../apps/web/src/app/api/ai/unified-chat/conversations/[context]/[id]/route.ts), AppShell, AI Knowledge manager, Reflection review.
- **Validation:** `ui-mocked` [performance-reflection-insights.spec.ts](../../../e2e/performance-reflection-insights.spec.ts) and [bsb-okf.spec.ts](../../../e2e/bsb-okf.spec.ts) (10/10, desktop and mobile); `real-stack` [unified-ai-chat.spec.ts](../../../e2e/integration/unified-ai-chat.spec.ts) (6/6).

### Protected context composition

- **Status:** Implemented
- **Problem/evidence:** General knowledge, approved Google Docs, and 5% Reflections have different permissions and data handling. Raw concatenation would bypass BSB ACL checks and reflection pseudonymization. The first pass also rendered a reloaded thread differently from the live answer, and an approved-note quote disappeared after reload.
- **Solution:** Each source keeps its own server authorization and retrieval behind the unified route. Live answers and reloaded history use one composer ([unified-answer.ts](../../../apps/web/src/lib/ai/unified-answer.ts)). A turn stores only the approved-note source and fact IDs, never the quote. On reload, [unified-bsb.ts](../../../apps/web/src/lib/ai/unified-bsb.ts) rechecks approval, publishability, Google version, and the service account's continued access, once per note per request; a failed check shows "Source access changed" instead of the quote. Reflection output is never forwarded to the knowledge or BSB engines.
- **Code paths:** [unified route](../../../apps/web/src/app/api/ai/unified-chat/route.ts), [migration](../../../supabase/migrations/20261204000002_unified_ai_threads.sql), General, BSB, and reflection API routes.
- **Validation:** [unified-ai-chat-route.test.ts](../../../tests/api/unified-ai-chat-route.test.ts) (11/11: live recheck, revoked note withheld, no Google check for a role that cannot see notes, no quote stored); `rls` [unified-ai-threads.rls.test.ts](../../../tests/rls/unified-ai-threads.rls.test.ts) (6/6).
- **Tradeoff:** Reopening a thread with approved notes adds two Google API calls per distinct note. This is accepted for revocation safety; no latency claim is made. Resume condition: measure with `pnpm performance:latency` if note-heavy threads feel slow.

## Change Log

- 2026-12-07: Removed duplicate page auth work, parallelized history reads, added route-loading feedback and an admin-only AI Knowledge shortcut. Local 30-sample server comparison is inconclusive; four after-only browser samples show the shell within 145–379 ms. Real-stack authorization and browser UI checks passed. Commit `a7f24f7b` is live as `dpl_47d9KKuTjEXyJrUTviyD6HvqGvjY`; signed-out API GET returned 401. Signed-in production behavior remains verified locally only.

- 2026-12-04: Replaced the unified-history reader's per-user Google ACL requirement with service-account version/access checks for approved notes. The app's super-admin role gate remains in place. Focused service-access tests and unified route tests passed locally. Commit `8948c58b` is live in production; signed-out access is denied with 401, while signed-in use remains unverified.

- 2026-12-04: Audited three chat engines and four entry points; recorded the intended one-page flow and security constraints. Implementation and verification remain in progress.
- 2026-12-04: Implemented thread list, reload, rename, and delete, with a shared answer composer and a live approved-note recheck. Validated with unit, RLS, real-stack, and mocked UI tests. Production release is pending.
