# Control Hub SFO: Xero Pricing Lookup

**Project proposal and implementation plan**  
**Prepared for:** Executive leadership, COO May Layugan, SFO billing and Accounting  
**Prepared by:** AI & Development Team  
**Revised:** November 20, 2026  
**Status:** Proposal for review; target first local try/test on December 4, 2026

## 1. Executive summary

SFO staff need to find the price previously billed to a customer for an item while preparing a new invoice in Xero. The source proposal says staff currently consult Salesforce records populated from Xero, then inspect invoices when a price is uncertain. It also says Xero item defaults may be blank because rates vary by customer. These workflow and data claims still need confirmation with SFO and Accounting before implementation.

Add a **read-only Xero Pricing Lookup** to Control Hub's existing **Seafood Factory Outlet (SFO)** workspace. Staff will search by item or customer and see historical invoice lines, dates, quantities, and prices with clear source and freshness information. Xero remains the invoicing system and source of historical invoice data. The lookup suggests evidence for a billing decision; it does not set a contractual price, create an invoice, or write back to Xero.

The first milestone is an authorized **local trial on Friday, December 4, 2026**. This is a compressed discovery, build, and test window, not a promise of production rollout or Salesforce decommissioning. The daily work plan is maintained in the [task tracker](../features/sfo-xero-pricing-lookup/task-tracker.md).

## 2. Control Hub context

- Control Hub already has an SFO workspace, `/sfo/performance`, SFO Marketing/Ad Spend and Revenue Forecast data, and a separate CRM tracker. The new lookup should appear as an SFO Operations destination rather than a new standalone app.
- SFO access is not one universal grant today. Marketing, Revenue Forecast, and CRM have separate authorization paths; Accounting department members have SFO read/write access through the shared Accounting check. The lookup needs an explicit server-side **read** policy for approved billing staff, Accounting, and administrators, plus route/navigation checks. Broad existing workspace access must not silently expose customer prices.
- The existing Control Hub `invoices` and `invoice_line_items` tables serve an internal invoice workflow. They are not evidence of a Xero customer invoice history. Use a separate, clearly named Xero import model and do not merge the two ledgers by name alone.
- Existing SFO performance and CRM behavior remains in place. Pricing lookup is a different billing workflow; it should link into the workspace without treating ad spend or CRM leads as invoice prices.

## 3. Proposed trial scope

### Lookup experience

1. **Item search:** Find an item by code or description; show the most recent matching invoice lines, including customer, invoice date/number, quantity, unit price, currency, and invoice status. If the source data supports it, show the ten most recent distinct customers, with the most recent transaction per customer. Do not label ten lines from one customer as ten customers.
2. **Customer search:** Find a customer and browse purchased items with their latest billed prices and prior transactions. Let the user open source context needed to verify a result in Xero.
3. **Interpretation safeguards:** Clearly distinguish historical billed price from current agreed price. Show discounts, tax treatment, credit/void status, and currency where available; exclude or visibly flag non-comparable transactions. Show the last successful sync time and an empty/error state.

### Data and integration

- Confirm the Xero organization/tenant, API permissions, invoice types/statuses, item and contact identifiers, historical date range, and handling of archived/merged customers before finalizing the schema.
- Store only the fields needed for lookup: Xero tenant and object IDs, customer and item identity, invoice identity/date/status, line identity, quantity, unit amount, currency and relevant adjustment context, source update time, and sync metadata. Index search and recent-history access; enforce tenant isolation and server-side authorization.
- Build a **read-only** server-side connector with securely stored OAuth credentials and rotating refresh tokens. Never expose tokens to the browser, logs, or the proposal. Verify current Xero API limits and supported incremental filters against official documentation during implementation; use pagination, bounded retries, and a resumable checkpoint.
- Backfill approved historical records into **local Supabase** for development and trial. Follow with a scheduled or manually triggered incremental sync only after its correctness is demonstrated. Show stale-data warnings if sync fails. Use sanitized fixtures if live Xero access is unavailable.

### Outside the December 4 trial

- Writing invoices, prices, contacts, or items to Xero; automatic price approval; replacing Control Hub CRM; changing SFO performance calculations.
- Production migration, production credential connection, production deployment, Salesforce sync shutdown, or Salesforce license cancellation. Each requires a later, explicit decision and evidence from the trial.
- A fixed sub-150 ms search or a claimed cost saving. Establish a local baseline and a meaningful target after sample volume and access patterns are known.

## 4. Daily plan: November 23–December 4, 2026

| Date | Focus and expected evidence |
| --- | --- |
| **Mon, Nov 23** | Walk through billing lookup with SFO/Accounting; confirm Salesforce and Xero source claims, sample item/customer questions, trial users, and acceptance examples. |
| **Tue, Nov 24** | Confirm Xero tenant, scopes, credential owner, data permissions, historical coverage, and price-comparison rules; record unknowns and obtain approved sanitized examples. |
| **Wed, Nov 25** | Design separate Xero import schema, row isolation, lookup authorization, route placement, sync checkpoint, and error/freshness states; review with owners. |
| **Thu, Nov 26** | Implement local migration and read-only connector/token handling; verify connection using approved credentials or fixtures. |
| **Fri, Nov 27** | Implement paginated historical import for contacts, items, and approved invoice lines; verify counts and sample source records in local Supabase. |
| **Sat, Nov 28** | Review backfill discrepancies, duplicate/changed invoice handling, void/credit edge cases, and recoverability; document fixes needed. |
| **Sun, Nov 29** | Prepare test fixtures, staff scenarios, and the December 4 trial script; reserve this day for review or catch-up rather than relying on live stakeholder availability. |
| **Mon, Nov 30** | Implement incremental sync, checkpointing, bounded retry, and observable last-sync status; test updates and failure recovery locally. |
| **Tue, Dec 1** | Implement server-side item/customer search, ordering, distinct-customer logic, pagination, and authorization tests. |
| **Wed, Dec 2** | Build the responsive SFO lookup screen, navigation, source/freshness labels, and empty/error states; verify desktop and mobile in a local browser. |
| **Thu, Dec 3** | Run focused end-to-end checks and side-by-side comparison against approved Xero/Salesforce examples; fix critical mismatches and brief trial users. |
| **Fri, Dec 4** | Run the first **local try/test** with SFO/Accounting users; record task outcomes, source parity, usability issues, blockers, and a go/no-go recommendation for further work. |

The schedule depends on timely access to approved Xero credentials and representative records. If either is missing, the December 4 trial uses sanitized fixtures and is reported as a workflow test, not a live-data parity test.

## 5. Trial acceptance and decisions

The December 4 trial is ready when authorized users can search both directions in Control Hub, see where each displayed price came from, distinguish stale or incomplete data, and compare agreed sample results with source invoices. Unauthorized users must be denied at the API as well as the page. The local import must resume safely after interruption without duplicate active lines. Focused tests and desktop/mobile browser checks must pass, and discrepancies must be recorded rather than hidden.

After the trial, SFO/Accounting should decide whether the results are accurate and usable enough for a broader pilot, what data corrections or policy decisions remain, and whether a later production deployment should be requested. Salesforce decommissioning is a separate operational and commercial decision after sustained parity and confirmed replacement of every required Salesforce use.

## 6. Dependencies and risks

| Dependency or risk | Trial response |
| --- | --- |
| Xero app/tenant access or representative data unavailable | Request owner-approved read access early; use sanitized fixtures for the workflow trial and mark live parity untested. |
| Historical invoice price misread as current agreed rate | Label as historical evidence; show date, customer, item, currency and adjustments; keep staff confirmation in Xero. |
| Incomplete or stale import | Expose last successful sync and error state; reconcile counts and samples; stop reliance on suspect results. |
| Customer price confidentiality | Enforce server-side SFO lookup policy, least-privilege database access, tenant isolation, and no client-side credentials. |
| Changed/voided invoices, duplicate lines, merged contacts | Use stable Xero IDs and idempotent upserts; test source changes and define exclusion/display rules with billing owners. |
| Tight calendar, including a weekend | Prioritize a read-only local trial; move unsupported extras to follow-up work with explicit evidence. |

## 7. Decisions needed before live-data implementation

1. SFO/Accounting confirms the real lookup workflow and which Salesforce reports, if any, remain necessary.
2. Xero administrator identifies the tenant, read scopes, credential owner, and approved local test data; no credentials are to be pasted into project documents.
3. Billing owner approves how discounts, tax, credit notes, voids, currency, and customer-specific contracts affect displayed comparisons.
4. Control Hub owner identifies which staff roles or individual grants may view customer prices.

**Source:** Revised from the supplied six-page *Project Proposal & Implementation Plan: Salesforce Decommissioning & Lightweight Xero Pricing Engine* (November 2026). Its Salesforce audit and Xero behavior descriptions are treated as inputs to verify, not as repository-verified facts or instructions to deploy.
