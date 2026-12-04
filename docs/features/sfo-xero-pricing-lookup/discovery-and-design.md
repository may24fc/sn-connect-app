# SFO Xero Pricing Lookup: Discovery and Design

**Drafted:** 2026-11-24  
**Scope:** November 23–25 discovery and design for a local, read-only trial  
**Review state:** User accepted the fixture-backed local-trial design on 2026-11-25. Live Xero app, tenant/data permissions, historical coverage, and source parity remain outside that approval.

## Confirmed task description and product direction

The task sponsor describes the current workflow as: staff open a **contact** in Salesforce, search that contact's **product**, and read the **product code and price they are paying**. Xero is used to create invoices. A staff member reportedly syncs Xero invoices into Salesforce so the product, code, and price are easier to find than by opening old Xero invoices one by one. This description is enough to set the lookup's primary navigation; the current workflow owner does not need to disclose his private process.

Build the proposed Control Hub experience **contact first**: search/select a Xero contact, search the products appearing on that contact's imported sales invoice lines, then show the item code, latest comparable **historical billed unit price**, invoice date/number/status, currency, discount/tax context, and older prices. Item-first search across customers remains a secondary path. The approved local-trial selection rule below chooses the first displayed historical line; do not silently substitute the current Xero item default or claim it is a contracted rate. A missing result must state the imported date coverage and sync status.

The reported Xero-to-Salesforce sync explains why Xero invoice history is a plausible source, but its data transformation and parity are unverified. A local fixture trial can validate the workflow without Salesforce access. Any claim that Control Hub replaces the Salesforce value requires an approved comparison sample later; it is not a prerequisite for drafting the lookup or building a fixture-backed local trial.

## Evidence and limits

- The supplied weekly screenshots show a **Sales & Revenue Dashboard – Month to Date** with top accounts, items sold, product revenue, days to sell out, sales status gauges, profit charts, and account rankings. One chart says “The report returned no results.” These are useful examples of the reporting context and possible account/item labels. They do **not** show an invoice line, customer-specific unit price, discount, tax treatment, Xero tenant, or a verified Salesforce-to-Xero mapping. The screenshots do not establish that the proposed lookup can replace any Salesforce report.
- The [proposal](../../proposals/sfo-xero-pricing-lookup-proposal.md) describes a desired historical billed-price lookup, but labels the current staff workflow and data assumptions as unverified. The repository has no Xero connector or imported Xero invoice history.
- Existing `/sfo/performance` and its SFO sidebar section provide a route location. The internal `invoices` and `invoice_line_items` tables represent another workflow and must not be reused as Xero history.

### Xero screenshots supplied November 25

The user supplied a redacted Xero sales invoice, Products and services rows and an item detail with latest transactions, a customer Contact Activity view, and the Connected apps page. They also reported that SFO staff use Salesforce to look up the price. This is observed UI evidence and a reported workflow, not API access, Salesforce price parity, or permission to copy a full invoice history. The invoice and item were visually matched by item code; no customer names or invoice numbers are retained here.

| Observation | Design consequence or limit |
| --- | --- |
| Invoice dated 25 Nov 2026, tax inclusive, amount in AUD, both lines marked `GST Free Income` with zero tax | Preserve invoice currency and line tax context; do not assume every invoice is tax free or that tax-inclusive UI prices equal an API field without checking source data. |
| Line 1: quantity 20, displayed price 80.00, amount 1,600.00; line 2: quantity 10, displayed price 38.00, amount 380.00; no discount value is visible | Store quantity, displayed/source unit amount, line amount, and discount separately. The two line calculations reconcile in this sample. A blank discount cell does not prove all invoices have no discounts. |
| Invoice shows full payment and amount due 0.00; the same customer's Contact Activity list labels the 25 Nov invoice **Paid** | The UI establishes a paid example. Confirm the source/API status before coding a status mapping. |
| The matched item detail labels 64.00 as **Purchase cost price** and 80.00 as **Sell sale price**; its sell tax rate is `GST Free Income` | The earlier cropped columns are purchase and sale defaults for this item. The sample invoice's 80.00 price matches the current sale default, but this one match does not establish a customer-specific pricing rule. Never present 64.00 purchase cost as a customer price. |
| Item **Latest transactions** lists sales invoices at 80.00 and purchase bills at 69.00; sales quantities display as negative inventory movements while the invoice itself shows positive quantity | Item activity mixes transaction types and quantity sign conventions. Filter to sales invoice lines for billed-price lookup and preserve the invoice quantity as represented by the invoice source, not the inventory activity sign. The item activity does not show customer names, so it cannot answer customer-specific history alone. |
| The customer's **Activity → Invoices** list shows invoice dates, paid dates, paid amounts, balances, and statuses; its search asks for amount, reference, or invoice number | This is a customer-first path to invoices but does not show item codes or line prices. The new lookup must join the Xero contact, invoice, and line records to answer a customer-and-item question. |
| The task sponsor says staff open a Salesforce contact, find a product, and read its code and price; Xero invoices are reportedly synced into Salesforce | Make contact → product code/price the primary path. The current Xero item default or latest invoice line may differ from the Salesforce value. Before claiming replacement or source parity, obtain one approved comparison or label the trial as workflow-only. |
| Connected apps page is visible and lists existing connections | The user can view that page. It does not prove authority to create a new connection, nor does it expose the API tenant ID, app scopes, or credentials. Do not modify existing connections. |

The sponsor's description is sufficient for contact-first design. The exact Salesforce field and private sync procedure are not required to proceed. The user approved a display rule for the local trial: use the most recent approved or paid sales invoice line for the selected contact and item, show its date and older prices, and label it as historical billed price. This chooses what appears first; it does not establish a contractual or Salesforce-equivalent price. Discounts, tax, currency, credits, and multiple lines for the same item still need visible context and source review.

## Nov 23: workflow and acceptance interview

The project team does not currently have access to the underlying weekly report records, and the workflow owner is unwilling to disclose his process. The sponsor's written contact → product → code/price description confirms enough of the user journey for the local design. The redacted Xero screenshots above supply sample invoice and navigation structure. Identify trial users by role or approved grant. A later billing review needs only the price-selection policy and an approved expected result, not the current owner's private process or Salesforce access for the developer.

**Approved initial super-admin local-trial acceptance (25 Nov 2026):**

1. A super admin opens a contact, finds a product code, and sees the latest approved/paid historical billed unit price with its invoice date and older prices.
2. Draft/voided records do not supply the first price; an empty or stale import state is clearly labelled.
3. A signed-in user without price access is denied at both the page and API.

If the trial uses fixtures, report it as a workflow trial with Salesforce/Xero price parity untested. These cases are **acceptance criteria**, not results; they pass only after the local implementation is validated.

Additional planned cases for implementation review:

| Case | Expected result to confirm |
| --- | --- |
| Contact with several purchased products | Search within that contact's imported sales invoice lines; show product code, latest historical billed unit price with source date/status, and a path to older lines. |
| Item code with sales to several customers | As a secondary item-first view, show recent historical lines and the latest line for each distinct Xero contact; do not call ten lines from one contact ten customers. |
| Salesforce comparison for one approved customer/item | Record the value staff would use from Salesforce, its meaning and date, then compare with the corresponding Xero invoice line. If an approved Salesforce answer is unavailable, report source parity as untested. |
| Same item with discounts, different tax modes or currencies | Display the original unit amount, discount, line amount, currency, tax mode, and invoice identity; do not silently compare unlike amounts. |
| Changed, voided, draft, or credited source document | Clearly flag or exclude it according to the approved billing rule; never present a voided line as the current recommendation. |
| Incomplete or failed import | Show the last successful sync and a clear warning; avoid presenting an empty result as proof of no prior sale. |
| User without the price grant | Deny both the page and lookup API, including direct URL requests. |

**Unconfirmed:** source parity and exact credit-note linkage in live Xero data. The initial acceptance and conservative display rules below are approved, but no implementation has passed them yet. The initial trial will use super admins only. Individual SFO billing/Accounting grants are deferred until named users are nominated for a later trial. The exact Salesforce page/field and private sync process are unnecessary for the contact-first design. If no comparison sample becomes available, use synthetic invoice lines to test the workflow and explicitly defer source parity.

## Nov 24: source and interpretation decisions

**Approved initial local-trial data choice (25 Nov 2026):** use synthetic, sanitized fixtures modelled on the observed Xero contact, item, invoice, line, and sync-status fields. Do not copy customer names, invoice identifiers, item codes, or actual prices from the screenshots into fixtures. Include at least two contacts, a shared item, two dated approved/paid prices for one contact/item, draft and voided examples, an empty search, and a failed or stale sync state. Include a discount/tax or currency variation to verify the displayed context. Fixture dates demonstrate ordering and coverage labels; they do not establish the historical range available from the real Xero tenant. The first local trial is a workflow and authorization test, not a live-data parity test.

**Approved initial local-trial display rule (25 Nov 2026):** show the source invoice **unit price** as the historical billed price; display discount, line amount, tax treatment, and currency as separate facts. Do not silently derive a discounted or tax-adjusted replacement price. Keep prices in their original currency and never merge or convert different currencies in a single comparison. Credit notes must not supply the first displayed price; flag any known credit effect alongside the related history. If fixture data does not establish a credit link, show that the effect is unknown rather than assuming there was no credit. Draft and voided invoices remain excluded from the first price under the approved Nov 23 rule. Add fixture examples for a discounted line, differing currency, and a credited invoice so these labels can be checked.

The real Xero API connection is a later, separately approved step. The user's Xero login and ability to view Connected apps do not by themselves establish permission to connect a new app or provide an API tenant ID, app registration, read scopes, consent, or a safe token store. Xero's connected-app guidance says the connecting user needs the applicable standard/administrator role and edit-connected-apps permission; the app must request scopes and receive consent for the chosen organization. These prerequisites should be checked with the Xero owner before live connection. No password or token should be shared in chat or committed to the repository.

An individual Xero login can help confirm what invoices, contacts, and items that user may view manually. It does not itself connect Control Hub to the API. For a later live integration, the organization must approve a Xero OAuth app, an authorized user must consent to the correct organization and read scopes, and the team must identify the resulting tenant and a secure credential custodian. The Xero administrator or owner must approve data retention, a history start date, and local test access. No password, token, or customer record belongs in this document. The billing owner must approve the comparison policy for credits, discounts, tax, currency, zero/negative quantities, free-text lines without item codes, and merged or archived contacts. Record whether source invoice links can be shown to trial users.

Current Xero documentation suggests the least-privilege OAuth scopes `accounting.invoices.read`, `accounting.contacts.read`, `accounting.settings.read` (for Items), and `offline_access` for refresh tokens, subject to the actual app/tenant configuration. Xero documents that paged invoice responses include line items, while an unpaged list response may omit them. `If-Modified-Since` is an HTTP header for incremental reads. Invoice amounts are in the invoice currency; `UnitAmount` and discounted `LineAmount` have different meanings. Request `unitdp=4` if the owner needs four-decimal source precision. Xero now documents a 1,000-call daily limit on the Starter tier and 5,000 on higher tiers, plus 60 per minute and five concurrent calls; the connected app's tier must be checked before selecting a backfill pace.

These are API capabilities, **not** confirmation that SFO has the necessary tenant, scopes, history, or permission to import it.

**Connection type decision (2 Dec 2026):** use a Xero **Web app** (standard OAuth 2.0 authorization code flow) on the free Starter tier, not a paid Custom Connection (client credentials, about AUD 10 per month per organisation once linked to a real organisation). The trade-off is that Control Hub must store and rotate refresh tokens: each refresh returns a new refresh token, and an unused one expires after 60 days. Since March 2026, Xero assigns granular scopes to new apps; the four scopes above are already granular. Implemented locally: connect/callback/status/check/disconnect routes for super admins, AES-256-GCM token encryption, and version-guarded rotation. Connecting registers a **disabled** `xero` source and downloads no contacts, invoices, or items; **Check access** returns only the organisation name and record counts. Test against the Xero Demo Company first; connecting the real organisation and importing its data still require the owner approvals above.

**Import (2 Dec 2026, local):** a super admin chooses the history start date and runs **Import from Xero**. The import reads contacts (including archived), items, and paged sales invoices (`ACCREC`, invoice date on or after the start, `unitdp=4`). Each page is written in one database transaction that replaces that invoice's lines. Later runs fetch only changes since the last successful run (`If-Modified-Since` with a 10-minute overlap). The lookup keeps using sample data until a super admin switches it to an imported organisation. Moving the start date later deletes older invoices, and **Disconnect** deletes all imported Xero data. Credit notes are not imported yet, so Xero-backed history does not flag credit effects.

## Nov 25: proposed implementation design

### Route and access

Add `/sfo/pricing-lookup` under **SFO Operations** in the existing sidebar and workspace route classification. The page, any access endpoint, and every search API should call one dedicated server-side `getSfoPricingLookupContext` policy. **Approved read rule (25 Nov 2026):** active `super_admin` users plus individually approved active SFO billing and Accounting users through a feature-specific grant. **Initial local-trial roster:** super admins only; create no individual SFO/Accounting grants until named users are nominated and approved for a later trial. Department membership by itself does not grant price access. Do not infer price access from general SFO workspace, Marketing, Revenue Forecast, or CRM grants. Return 401 for no session and 403 for a signed-in user without the lookup grant; use the existing page convention for inaccessible navigation. Recheck the policy for each API call, with no client-supplied role or tenant trusted.

Use a server-only import identity for writes. Imported tables should have RLS enabled and forced, deny browser writes, and expose only the approved tenant's rows through authorized server queries or narrowly scoped database policies. A service-role client bypasses RLS, so each service-role read must explicitly constrain `tenant_id` to the approved connection. Store the lookup's active tenant mapping server-side; never accept arbitrary `tenant_id` from the browser. The exact grant mechanism and approved role list need owner review before a migration.

### Separate import model

Proposed `sfo_xero_` tables, with Xero IDs stored as source identifiers and a local surrogate key only where useful:

| Table | Minimum fields and keys | Purpose |
| --- | --- | --- |
| `sfo_xero_connections` | tenant ID unique; display name; enabled state; approved history start; last successful sync; last attempted sync; last error class | Tenant allowlist and user-visible freshness. No plaintext OAuth tokens. |
| `sfo_xero_contacts` | `(tenant_id, contact_id)` unique; name; contact number if approved; status; source updated time | Stable customer identity across renamed contacts. |
| `sfo_xero_items` | `(tenant_id, item_id)` unique; code; description/name; status; source updated time | Searchable catalog identity; retain line-level item code because old invoices may differ from current item data. |
| `sfo_xero_invoices` | `(tenant_id, invoice_id)` unique; contact ID; invoice number; type; status; date; currency; line amount type; source updated time | Source document context, including changed or voided status. |
| `sfo_xero_invoice_lines` | `(tenant_id, invoice_id, line_item_id)` unique when `LineItemID` is present; stable fallback strategy to be validated on approved samples; item ID/code and description as invoiced; quantity; unit amount; discount; line amount; tax amount/type; source updated time | Historical pricing evidence. Never use display text as the sole identity. |
| `sfo_xero_credit_effects` (later live import) | tenant ID; source credit ID; related invoice ID where verified; date/status; currency; amount; source updated time | Flag known credits in invoice history without guessing a net item price. Confirm source linkage before implementing live import. Synthetic fixture can exercise the flag first. |
| `sfo_xero_sync_runs` | tenant ID; phase; start/end; status; pages/counts; safe cursor; error class | Audit and restart state without logging customer data or tokens. |

Use `numeric` for monetary values and quantities, preserving the source's precision; never calculate prices with JavaScript floating point. Index `(tenant_id, item_code, invoice_date DESC)`, `(tenant_id, contact_id, invoice_date DESC)`, and invoice identity paths after the actual query shape and volume are known. Keep names searchable within the authorized tenant. Do not import unrelated report totals, Salesforce-only rankings, or internal invoices.

For the first local trial, use a fixed synthetic tenant/source marker and generated fixture IDs in these separate tables. Keep a `source_kind`/fixture flag in server-side metadata so a fixture row can never be mistaken for a live Xero row. The `sfo_xero_credit_effects` fixture only exercises the visual warning; live credit relationships remain deferred. Do not seed real customer, item, or invoice data from screenshots.

The initial price source should take sales invoices (`ACCREC`) only. **Approved local-trial first-display rule (25 Nov 2026):** for the selected contact and item, order `AUTHORISED` or `PAID` sales invoice lines by invoice issue date descending and show the latest line's invoice **unit price**, date, status, currency, and source invoice, with older lines accessible. Draft and voided invoices do not supply the first price. Keep submitted invoices separate and flag known credit effects in history; credit notes never supply the first price. If one invoice has multiple lines for the same item, show those lines separately rather than silently choosing one. This is historical billed evidence, not a claim about the business's contractual price or a verified Salesforce value. Preserve source status so later corrections can remove a line from the comparable set. A live credit-note linkage model requires source validation before any net billed-price calculation.

### Import checkpoint and freshness

Use one tenant-scoped sync job/lease so token rotation and checkpoint writes cannot race. For backfill, read a bounded date window, page through Xero invoices with line details, upsert invoice and line identities in one local transaction per page, then commit the page checkpoint. Replaying a page must be idempotent. If a changed invoice removes a line, replace or tombstone its imported line set as part of that invoice transaction. Save an extraction watermark and use an overlap window for incremental `If-Modified-Since` scans; only advance the successful watermark after all pages, reconciliation, and local writes complete. Keep failed attempts distinct from the last successful sync. Recheck source paging behavior with an approved tenant before fixing the cursor strategy.

Encrypt refresh tokens in an approved server-side secret store, rotate and persist each replacement atomically, and keep token values out of logs, database rows visible to users, and API responses. Retry bounded transient failures; honor `Retry-After` for 429 responses; stop and surface reconnect action on authorization failure. The page should show **last successful sync**, **import in progress/failed**, and **coverage start**, and label all prices as *historical invoice evidence*. An empty search before initial sync or after a failed sync must say that data may be incomplete.

For the fixture trial, replace live-sync wording with **Sample data**, **fixture loaded at**, and **sample coverage**. A simulated failed-sync fixture can test the warning state, but it must be labelled as simulated. Do not present fixture load time as a successful Xero sync or imply that a fixture no-result means no prior sale in Xero. Live checkpoint, token rotation, and freshness claims are exercised only after an approved connection exists.

```mermaid
flowchart LR
  S[Synthetic fixtures for first local trial] --> D[Local tenant-scoped Xero-shaped tables]
  X[Later approved Xero tenant] --> I[Server-only paged read and checkpoint]
  I --> D
  D --> A[Authorized lookup API]
  A --> U[SFO pricing lookup with source labels]
  I --> F[Sync run and last successful timestamp]
  F --> U
  S --> L[Fixture load time and sample coverage]
  L --> U
```

### Implementation boundary after Nov 25 review

1. **Approved for the first local trial:** build the separate local schema, fixture-backed read source, contact-first SFO route, super-admin-only page/API policy, historical-price labels, and sample coverage/failure states. Validate against **local Supabase**. The approved acceptance cases above remain to be tested after implementation.
2. **Later live connection:** the Xero owner must approve the app, tenant, read scopes, credential path, historical coverage, and retention. Validate line IDs, item links, precision, statuses, and credit relationships against approved source samples before importing real records or claiming Salesforce parity.
3. **Later broader user trial:** nominate and individually grant SFO billing/Accounting users; department or workspace membership alone remains insufficient.

No staging or production target is part of this local trial.

## Source references

- [Xero Accounting Invoices API](https://developer.xero.com/documentation/api/accounting/invoices)
- [Xero OAuth scopes](https://developer.xero.com/documentation/guides/oauth2/scopes/)
- [Xero connected-app permissions](https://central.xero.com/0/article/Getting-started-with-Xero-Connected-Apps-UK)
- [Xero token handling](https://developer.xero.com/documentation/best-practices/data-integrity/managing-tokens/)
- [Xero rate limits](https://developer.xero.com/documentation/best-practices/api-call-efficiencies/rate-limits/)
- Repository: [`sfo-access.ts`](../../../apps/web/src/lib/sfo-access.ts), [`crm/_lib.ts`](../../../apps/web/src/app/api/crm/_lib.ts), [`sfo/performance/page.tsx`](../../../apps/web/src/app/%28app%29/sfo/performance/page.tsx), [`Sidebar.tsx`](../../../packages/ui/src/layout/Sidebar.tsx), [`create_invoices_tables.sql`](../../../supabase/migrations/20260210000004_create_invoices_tables.sql).
