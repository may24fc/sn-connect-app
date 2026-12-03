# SFO Pricing Lookup: Local Trial Readiness

**Prepared:** 2026-11-30 for the planned Dec 4 super-admin try/test. **Environment:** local Supabase and local Control Hub only. **Dataset:** synthetic fixtures. This note is an engineering preflight, not staff acceptance or a live-source comparison.

## Preflight results

| Check | Result | Evidence |
| --- | --- | --- |
| Customer A → item 01 | Pass | Browser showed **AUD 55.00** from the 20 Nov paid invoice, older **AUD 52.00**, separate 10% discount and AUD 99.00 line amount, plus known credit warning. |
| Draft and voided prices | Pass | Browser history marked AUD 72.00 draft and AUD 70.00 voided as excluded; neither became the headline price. |
| Same item on two invoice lines | Pass | Customer A's item 02 showed two separate lines at AUD 22.00 and AUD 24.00. |
| Customer B and distinct customers | Pass | Customer B's item 01 showed **USD 60.00**, without Customer A's AUD price. Item-first search showed one latest row for each of the two sample customers. |
| Empty search and simulated failure | Pass | Unknown customer produced an explicit sample empty state. A local database failure flag reached the real API and displayed the warning on the super-admin page; the screenshot was inspected. Reloading the canonical seed cleared the flag, passed SQL reconciliation, and the normal browser run confirmed the warning was absent. |
| Access | Pass | Signed-out API returned 401; signed-in admin API returned 403 and the page was inaccessible. Super-admin page and search API worked. |
| Layout and diagnostics | Pass | Focused Playwright run at 1440px and 390px, including dark mode; no page console errors or horizontal mobile overflow. Desktop and mobile pricing screenshots were inspected. |

The focused check used a manually started `pnpm dev:web` server and local Supabase, then these PowerShell commands:

```powershell
$env:PLAYWRIGHT_WEB_PORT='3001'
pnpm exec playwright test --config playwright.local.config.ts e2e/sfo-pricing-lookup.spec.ts --reporter=line
Remove-Item Env:PLAYWRIGHT_WEB_PORT
```

Result: **2 passed, 1 optional test skipped** on 2026-11-30. The optional database-to-browser failure test was run separately with `E2E_SFO_REAL_FAILURE=true` and **passed 1/1**. The local seed was restored afterward and SQL reconciliation passed. The [trial script](local-trial-script.md) gives the staff-facing steps and expected values.

## Dec 4 owner session

Use an active super-admin account in the local Control Hub. Ask the owner to complete each step in the [trial script](local-trial-script.md) and record **Pass / Fail / Not run**, observed value, and any confusing wording. In particular, confirm that staff understand **historical billed unit price** as prior invoice evidence rather than a current agreed price. Run the local simulated-failure and reload steps with the owner if time allows. Keep screenshots and notes free of real customer information.

**Engineering recommendation:** go for the local, fixture-only super-admin try/test. The owner session and business acceptance have not happened. The owner should record the observed values and any wording concerns from the trial script, confirm whether historical billed unit price answers the staff's question, and decide whether to authorize planning a later connected Xero pilot and Salesforce comparison. A connected Xero pilot, Salesforce price parity claim, broader staff grants, or production deployment requires separate evidence and approval. No business go/no-go decision is claimed here.
