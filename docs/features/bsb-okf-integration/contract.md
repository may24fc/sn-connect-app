# BSB OKF v0.2 integration contract

## Scope and identity

- BSB automatically discovers native Google Docs in the configured `BSB_INTAKE_FOLDER_IDS` folder trees, including subfolders, once daily. The first run also imports existing Docs. Each discovered Doc is exported verbatim to a private draft; no model call or publication occurs at intake. Manual import by pasted Doc link remains available for recovery. `BSB_GOOGLE_DOC_ID` is unused.
- Each intake folder must be accessible to the Google service account. It must retain enough access to export Docs and list their permissions for approval. The API credential keeps the `drive.readonly` scope. The worker rechecks folder membership before exporting a queued Doc.
- Each Doc has its own draft → approved → revoked lifecycle, classification, retention, and processor. A changed approved Doc is automatically returned to draft; revoked Docs are never auto-reimported. A human admin with direct Google access reviews the draft and approves it.
- Every confirmed, active SN Connect admin or super-admin can ask an approved Doc. Chat rechecks the Doc version through the service account before sending candidate passages to OpenAI. A user does not need their own Google permission to ask BSB; draft passage review and approval still require that permission.
- The Supabase service role is used only by server routes. `bsb_okf_sources` has no client RLS policies. Draft OKF content is separate from the ordinary AI Knowledge tables and embeddings.

## Source and approval state, 2026-11-26

| Item | Evidence/status |
| --- | --- |
| Exact note | User supplied the first Google Doc link. The source is now imported by pasted link through the register; `BSB_GOOGLE_DOC_ID` is no longer used by the app. The service account read this Doc as an untrashed native document. |
| Tenant | User identified SN Connect / SN Group as the source tenant and authorized go-live on November 24. |
| Processor | User chose OpenAI. The source row must explicitly record `openai` before the note can reach that processor. |
| Classification and retention | User supplied `Recording` and `Never` on November 24. The schema represents indefinite retention as `retention_rule=never`. Access expiry is optional; current Drive permission and revocation remain active gates. |
| Release decision | User directed that organizer, business, notice, processing evidence, and separate reviewer fields be disregarded for this first release. The approving admin is recorded in the row. |
| Current Drive ACL | The service account initially read the file but `permissions.list` returned 403. After the user granted it Editor on this Doc, `permissions.list` returned a complete ACL on November 24. The API credential retains the `drive.readonly` scope. Direct Google access remains required for draft review and approval. |
| Prior reader grant | User named Cef admin (`cefjumaoas29@gmail.com`), granted that email direct Viewer access, and approved the Doc in production on November 25. This was the November 2026 reader policy; the December 1 automatic-intake change broadens approved-note chat to all active admins/super-admins once deployed. |
| General sharing | A read-only ACL check on November 26 found an `anyone with the link` Viewer permission alongside Cef and service-account direct permissions. BSB chat does not accept link sharing as authorization, but the Doc itself is readable by people who possess its link. |

## API and publication

- `GET /api/bsb/sources`: admin-only Approval Register metadata and intake failure codes; it does not return OKF text. `GET /api/bsb/sources?id=<uuid>` returns only draft passages after checking the requesting admin's confirmed email against the current Google permission list and verifying the Doc has not changed.
- `GET /api/cron/bsb-intake`: requires `Authorization: Bearer $CRON_SECRET`; scans the configured folder trees and queues new, changed, or failed Docs. The Inngest BSB worker verifies folder membership, stores an automatic private draft, and records a code-only failure when import cannot complete. `import_source=auto` and a null `imported_by` distinguish the worker from a human importer.
- `POST /api/bsb/sources`: admin-only Google Docs export to a private draft, after confirming the importing admin has their own direct Google permission. No Drive enumeration, model call, or ordinary AI Knowledge indexing.
- `PATCH /api/bsb/sources`: an active admin records classification, retention, and processor. Approval requires the approving admin's direct Google permission and the current source version. Revocation stops chat immediately. Import, approval, and revocation are server-confirmed mutations.
- `POST /api/bsb/chat` — **removed in PR6 (2026-12); the quote-only behaviour below is superseded.** Approved notes now reach chat only through `POST /api/ai/unified-chat` (admins only), which retrieves chunks of the note, answers in prose with `[n]` citations, rechecks eligibility and the live Drive version at use time, and honours the `AI_BSB_GENERATION_DISABLED` kill switch. See `docs/features/unified-rag-assistant/plan.md` (D12, D16) and `docs/apps/web/api/ai.md`. The original contract: requires a confirmed active admin or super-admin, live approval and retention rule, and an unchanged source version. The server selects from verbatim OKF passages through OpenAI, validates the selected passage ID, and returns only that exact quote with a citation. Unsupported questions abstain. It has no semantic cache or ordinary AI Knowledge fallback. Requests are limited to 20 per account per hour; Google and OpenAI calls have timeouts.

The OKF v0.2 draft stores the full exported text verbatim as `sourceText` and derives bounded passages that must each occur in that snapshot. It does not infer commitments, owners, or decisions from the note. The model receives only candidate passages after approval and may select one ID or abstain; source instructions cannot become response instructions.

## Automatic intake operations

- Set `BSB_INTAKE_FOLDER_IDS=1-NUhLoTm7hHLdjvkpO5eCgLedgbOqmQh,1tzyeKvD-OCVlYdoTFaGI6SWvT9z8I454` on the Control Hub app. The first root is Google Meet (444 Docs in 73 subfolders at the December 1 scan); the second is Grok/Plaud Bot Transcripts (133 Docs in five subfolders). The scanner handles only native Docs in these trees, not shortcuts or arbitrary shared Drive content.
- Keep `CRON_SECRET`, the existing Inngest connection, and the Google service-account credentials available to the Control Hub deployment. `apps/web/vercel.json` invokes `/api/cron/bsb-intake` once daily (`15 2 * * *`); the worker processes up to 20 Docs per minute and retries failures. A scan returns aggregate counts only. The first scan queues all existing eligible Docs, so the backfill completes gradually.
- Apply both December 1 BSB migrations before deploying the new server routes; otherwise the register and automatic worker cannot use `import_source` or `bsb_intake_failures`. The source register shows private drafts and code-only failures. Correct access or content problems and let the next scan retry; revoked Docs are skipped.

A read-only export of the exact Doc on November 24 produced 26,439 characters and 62 bounded passages, within the parser limits. The text was not logged or saved in the repository. It was imported as one private draft into **local** Supabase and was not sent to a model at import time. A later authorized local chat test sent selected passages to OpenAI.

A fresh export was compared with the stored local `sourceText` by exact string equality; all 62 passages were verified as substrings of that snapshot. The checks returned true without printing the note.

## Validation state

All four BSB SQL migrations were applied to local and production Supabase on November 24. Local direct table reads by anon and authenticated roles were denied with `42501`. The local approved-reader, stale-version, revocation, and citation cycle passed with a real OpenAI call. Production was released on November 24; the first real source was approved on November 25 and a user-supplied screenshot shows one cited answer as Cef. The November 26 audit did not independently repeat that signed-in production journey; see the [optimization and audit record](optimization.md).

The December 1 automatic-intake migrations (`20261201000001`, `20261201000002`) were applied to **local** Supabase only. A live metadata scan discovered 444 Docs in the Google Meet tree and 133 in the Grok/Plaud tree. Two sample Docs became private automatic drafts locally; two unsupported Docs produced code-only failure records. Intake does not call OpenAI. After the owner updated folder sharing, one sampled Doc from each tree exposed a complete ACL to the service account and listed Cef as a user. Production configuration, migrations, and deployment are pending.
