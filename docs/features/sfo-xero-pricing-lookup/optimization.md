# SFO Xero Pricing Lookup Reliability Record

## Relevant Code Map

| Area | Paths |
| --- | --- |
| Synthetic price evidence and status mapping | [`fixture-source.ts`](../../../apps/web/src/lib/sfo-xero-pricing/fixture-source.ts), [`fixture-source.test.ts`](../../../tests/lib/sfo-xero-pricing-fixture-source.test.ts) |
| Manual local load and recovery | [`fixture.sql`](../../../supabase/seed/03_sfo_xero_pricing_fixture.sql), [`fixture_verify.sql`](../../../supabase/seed/03_sfo_xero_pricing_fixture_verify.sql) |
| Simulated warning state | [`simulate_failure.sql`](../../../supabase/seed/03_sfo_xero_pricing_simulate_failure.sql) |
| Data boundary | [`20261126000001_sfo_xero_pricing_lookup.sql`](../../../supabase/migrations/20261126000001_sfo_xero_pricing_lookup.sql) |
| Authorized reads | [`access.ts`](../../../apps/web/src/lib/sfo-xero-pricing/access.ts), [`repository.ts`](../../../apps/web/src/lib/sfo-xero-pricing/repository.ts), [`route.ts`](../../../apps/web/src/app/api/sfo/pricing-lookup/route.ts), [`route.test.ts`](../../../tests/api/sfo-pricing-lookup-route.test.ts), [`local.test.ts`](../../../tests/integration/sfo-pricing-lookup-local.test.ts) |
| User flow | [`page.tsx`](../../../apps/web/src/app/%28app%29/sfo/pricing-lookup/page.tsx), [`SfoPricingLookupPage.tsx`](../../../apps/web/src/components/sfo/SfoPricingLookupPage.tsx), [`Sidebar.tsx`](../../../packages/ui/src/layout/Sidebar.tsx), [`sfo-pricing-lookup.spec.ts`](../../../e2e/sfo-pricing-lookup.spec.ts) |
| Xero connection (OAuth, token storage, access check) | [`20261202000004_sfo_xero_oauth_connection.sql`](../../../supabase/migrations/20261202000004_sfo_xero_oauth_connection.sql), [`xero-oauth.ts`](../../../apps/web/src/lib/sfo-xero-pricing/xero-oauth.ts), [`connect/route.ts`](../../../apps/web/src/app/api/sfo/xero/connect/route.ts), [`callback/route.ts`](../../../apps/web/src/app/api/sfo/xero/callback/route.ts), [`connection/route.ts`](../../../apps/web/src/app/api/sfo/xero/connection/route.ts), [`verify/route.ts`](../../../apps/web/src/app/api/sfo/xero/verify/route.ts), [`XeroConnectionPanel.tsx`](../../../apps/web/src/components/sfo/XeroConnectionPanel.tsx), [`sfo-xero-oauth-route.test.ts`](../../../tests/api/sfo-xero-oauth-route.test.ts) |
| Xero import and lookup source selection | [`20261202000005_sfo_xero_import.sql`](../../../supabase/migrations/20261202000005_sfo_xero_import.sql), [`xero-import.ts`](../../../apps/web/src/lib/sfo-xero-pricing/xero-import.ts), [`sync/route.ts`](../../../apps/web/src/app/api/sfo/xero/sync/route.ts), [`access.ts`](../../../apps/web/src/lib/sfo-xero-pricing/access.ts), [`repository.ts`](../../../apps/web/src/lib/sfo-xero-pricing/repository.ts), [`sfo-xero-import.test.ts`](../../../tests/lib/sfo-xero-import.test.ts), live opt-in test in [`sfo-pricing-lookup.spec.ts`](../../../e2e/sfo-pricing-lookup.spec.ts) |

## Visual Guide

```mermaid
flowchart LR
  S[Manual local seed] --> G[Fixture-only tenant guard]
  G --> R[Replace synthetic child rows]
  R --> M[Fixture load time and sample coverage]
  M --> A[Future authorized API]
  A --> U[Super-admin lookup page]
  F[Simulated local failure] --> M
```

## Reliability Entries

| Status | Problem and evidence | Delivered approach and paths | Validation or resume condition |
| --- | --- | --- | --- |
| Implemented | Upserts left removed or changed fixture lines behind on reload. | The manual seed now deletes and recreates only the fixed fixture tenant's child rows after rejecting a source marked live Xero; it clears the simulated warning on reload. `fixture.sql`. | On local Supabase, changed a paid invoice to voided and inserted a stale line, reloaded, then passed the SQL reconciliation. |
| Implemented | Two lines for the same item on one invoice could be mistaken for one price. | Added distinct line IDs and preserved both in `headlineLines`. `fixture-source.ts`, `fixture.sql`. | Focused Vitest and SQL reconciliation passed with both item lines present. |
| Implemented | Fixture load time or a failed trial state could be mistaken for a successful Xero sync. | Kept fixture load metadata separate from `last_successful_sync_at`; mapped missing, sample, simulated-failure, and fixture-error states. `fixture-source.ts`, `simulate_failure.sql`. | Local failure flag was set and read, then cleared by reload; focused Vitest passed. |
| Deferred | A live import could have changed invoices, missing line IDs, retries, or unverifiable credit links. No approved Xero connection or source sample exists. | Superseded on 2026-12-02 by the entry below for invoices and lines; credit-note linkage is still deferred. | Resume credit linkage after reviewing real credit-note allocations. |
| Implemented | Live import must be replayable, keep line changes exact, respect Xero rate limits, and never present partial data as current. | One run per tenant (database lease; stale runs abandoned after 15 minutes). Contacts, items, and paged sales invoices (`unitdp=4`, `Type=="ACCREC"` plus a date filter) are written through database functions, one transaction per page; each imported invoice's lines are replaced. Calls are spaced at 1.1 s or more, a 429 is retried once within 60 s and otherwise stops the run, and 5xx errors are retried. Later runs send `If-Modified-Since` with a 10-minute overlap. The watermark advances only after every phase succeeds; failures are recorded and shown. Moving the history start later deletes older invoices. Disconnect deletes all imported Xero data. `xero-import.ts`, migration `20261202000005`. | Rolled-back local SQL tests (history start required, single-run lease, item-code reuse, line replacement with a fallback ID, retention deletion, lookup-source guard); 3 focused Vitest cases; the live Demo Company import (83 contacts, 15 items, 49 invoices, 54 lines in about 3 s; an incremental rerun succeeded). Not measured: multi-year history. The run is synchronous inside one request, capped at 200 pages × 200 invoices. |
| Implemented | A service-role read bypasses RLS and could expose another tenant or inactive user's prices. | One policy checks the current active super-admin row per request; the server fixes the fixture tenant, and each repository read filters by tenant. The route disables caching. `access.ts`, `repository.ts`, `route.ts`. | Five route/access tests, web typecheck, and one read-only local Supabase integration test passed on 2026-11-30. |
| Audited | The fixture query materializes at most 1,000 source rows per stage to bound trial reads; a larger live history could be incomplete. | Responses carry `historyIncomplete` or `incomplete`; do not claim full live coverage. `repository.ts`. | Revisit with approved live history volume and a paged query or database function before a connected pilot. |
| Implemented | Staff currently open a customer before checking old invoice prices; showing an item list first would add a search step and obscure whose price is shown. | The page defaults to customer search, then shows that customer's eligible items and historical invoice lines. A secondary item view returns one row per distinct customer. See [`ui-reference-review.md`](ui-reference-review.md). | Focused Playwright passed as local super admin at 1440px and 390px, including repeated lines, empty search, simulated warning, dark mode, and admin denial. Screenshots inspected; no page console errors or horizontal mobile overflow. |
| Implemented | The free Xero Web app uses rotating refresh tokens. A lost rotation, two concurrent refreshes, or a plaintext token row would break or expose the connection. | AES-256-GCM token encryption with a server-only key; a one-call save function stores the grant and its tenants atomically; refreshes write only when `token_version` is unchanged and re-read after losing a race; `invalid_grant` marks the grant as needing reconnection instead of retrying. `xero-oauth.ts`, migration `20261202000004`. | Rolled-back local SQL test (reconnect replaces grant; fixture tenant collision refused); six focused Vitest cases including tamper rejection and version-guarded rotation. A live refresh needs a real connection that has passed the 30-minute access-token lifetime. |

## Change Log

- 2026-11-30: Reviewed fixture reload and duplicate-line risks; implemented the local-only replacement seed, repeated-line case, and failure-state mapping. Validated with focused tests and explicit local database mutation/reload checks. Live import reliability remains deferred.
- 2026-11-30: Added the authorized database-backed read API and reviewed the service-role/tenant boundary and bounded query behavior. Local integration and focused access tests passed; live-scale pagination remains unmeasured and deferred to the connected pilot.
- 2026-11-30: Built and browser-checked the contact-first UI. Reused Control Hub components and verified the local fixture flow at desktop/mobile sizes and dark mode. Live-source parity remains outside the fixture trial.
- 2026-12-02: Added the read-only Xero Web app connection with encrypted, version-guarded token rotation. Validated with focused tests, a rolled-back local SQL test, and local Playwright. No live refresh or import has run yet.
- 2026-12-02: Verified a live token rotation against Xero and built the Demo Company import (transactional pages, line replacement, rate-limit spacing, incremental `If-Modified-Since`, retention on history-start change and disconnect). The import ran live in about 3 s; scale beyond the Demo Company is unmeasured.
