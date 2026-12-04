# Unified AI Chat Optimization

## Current Status

One page now replaces the duplicate entry points and separate histories, backed by durable mixed-source threads. This record tracks the reliability, complexity, security, and user-flow tradeoffs. No latency improvement is claimed.

## Relevant Code Map

- [AppShell](../../../apps/web/src/components/layout/AppShell.tsx): current header launcher and conversation orchestration.
- [Shared AIChatbot](../../../packages/ui/src/components/AIChatbot.tsx): existing chat controls and presentation.
- [General chat route](../../../apps/web/src/app/api/ai/chat/route.ts): knowledge retrieval and ordinary conversation storage.
- [BSB chat route](../../../apps/web/src/app/api/bsb/chat/route.ts): approved Google Doc passages and source access checks.
- [Reflection chat route](../../../apps/web/src/app/api/performance/insights/chat/route.ts): reflection snapshot, pseudonymization, and owner-scoped history.
- [Reflection panel](../../../apps/web/src/components/performance/insights/ReflectionInsightsPanel.tsx): separate reflection chat UI.
- [AI Knowledge manager](../../../packages/ui/src/components/ai-knowledge/AIKnowledgeManager.tsx): separate embedded playground.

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

- 2026-12-04: Replaced the unified-history reader's per-user Google ACL requirement with service-account version/access checks for approved notes. The app's super-admin role gate remains in place. Focused service-access tests and unified route tests passed locally. Commit `8948c58b` is live in production; signed-out access is denied with 401, while signed-in use remains unverified.

- 2026-12-04: Audited three chat engines and four entry points; recorded the intended one-page flow and security constraints. Implementation and verification remain in progress.
- 2026-12-04: Implemented thread list, reload, rename, and delete, with a shared answer composer and a live approved-note recheck. Validated with unit, RLS, real-stack, and mocked UI tests. Production release is pending.
