# SFO Pricing Lookup Local Trial Script

**Prepared:** 2026-11-30; updated after local browser checks. **Audience:** active super admins. **Data:** synthetic local Supabase fixtures only. The SFO page and API are available in the local build. The owner's try/test remains scheduled for Dec 4. No Xero or Salesforce parity conclusion can be drawn from this trial. See the [trial-readiness note](trial-readiness.md) for automated results and remaining limits.

## Before the session

1. Start local Supabase, then apply and verify the fixture using the explicit local commands in [`supabase/seed/README.md`](../../../supabase/seed/README.md). Record the load time and coverage shown by the page. The expected sample coverage is **1 Sep–25 Nov 2026**.
2. Sign in as an active super admin. Open `/sfo/pricing-lookup`. Confirm it says **Sample data** and **historical billed price**, and shows a fixture load time and sample coverage. It must not say that Xero synced successfully.
3. Have a signed-out browser and a signed-in non-super-admin account available for access-denial checks. Do not use real customer names or invoices.

## Staff scenarios and expected results

| Step | Action | Expected result |
| --- | --- | --- |
| 1 | Search for `Sample Customer A`, choose `SAMPLE-ITEM-01`. | Latest eligible unit amount is **AUD 55.00** from the **20 Nov 2026 paid** invoice; discount **10%**, line amount **AUD 99.00**, and tax context remain separate. Older paid **AUD 52.00** is visible with a known credit-effect warning. |
| 2 | Inspect that item's history. | The newer **25 Nov draft AUD 72.00** and **24 Nov voided AUD 70.00** may appear as excluded evidence but do not replace the headline price. |
| 3 | For Customer A, choose `SAMPLE-ITEM-02`. | The **7 Oct authorised** invoice shows **two separate lines**, unit amounts **AUD 22.00** and **AUD 24.00**; neither is silently merged. |
| 4 | Search for `Sample Customer B`, choose `SAMPLE-ITEM-01`. | The price is **USD 60.00** from its own authorised invoice. Customer A's AUD history is absent. No currency conversion is shown. |
| 5 | Search `Unknown Customer` or an unknown item. | A clear sample-data empty state appears. It does not claim Xero has no previous sale. |
| 6 | Open the page and lookup API while signed out, then as a non-super-admin. | Signed out: **401** on API. Signed in without the grant: **403** on API. The page and navigation follow the app's inaccessible-route convention. Direct URLs remain denied. |
| 7 | Apply [`03_sfo_xero_pricing_simulate_failure.sql`](../../../supabase/seed/03_sfo_xero_pricing_simulate_failure.sql) to **local** Supabase, then refresh. | A clearly **simulated fixture failure** warning appears with the last fixture load time and sample coverage still visible. Empty results are labelled potentially incomplete. |
| 8 | Reload [`03_sfo_xero_pricing_fixture.sql`](../../../supabase/seed/03_sfo_xero_pricing_fixture.sql), run its verification script, then refresh. | The warning clears; the canonical sample rows and prices return without duplicates or stale lines. |

## Record results

For each step, record **Pass / Fail / Not run**, role, browser/viewport, observed value or status, and a screenshot or request trace for any mismatch. Capture the fixture load time and the local seed verification output. Do not record real account credentials or customer data. A super-admin trial can proceed only after the page and API pass their focused local tests; source parity and a live Xero connection remain separate decisions.
