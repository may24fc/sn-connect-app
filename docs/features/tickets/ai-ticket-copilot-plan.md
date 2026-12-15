# AI Ticket Copilot — Implementation Plan

Status: **Planned** (2026-12-02). Tracked in [task-tracker.md](task-tracker.md).

## Goal

Every new ticket automatically receives an AI-generated triage suggestion that a super-admin reviews in the ticket panel. The AI never acts on its own: it suggests, and a super-admin copies or applies.

Decisions confirmed with the product owner on 2026-12-02:

| Decision | Choice |
| --- | --- |
| Scope | IT **and** HR tickets. HR text is redacted before it reaches the model, and HR tickets never get a coding-agent prompt. |
| Delivery | Super-admin ticket panel only (no Telegram DM, no GitHub issue in v1). |
| Autonomy | Suggest only. Every change is applied by a super-admin. |

## Current Flow (baseline)

- Web form: `POST /api/tickets` ([route.ts](../../../apps/web/src/app/api/tickets/route.ts)) inserts `status = 'new'`, notifies super-admins, and queues the Telegram outbox.
- Telegram forum: `/ticket` reply → [telegram-community-webhook.ts](../../../apps/web/src/lib/telegram-community-webhook.ts) → `create_ticket_from_telegram` RPC. Always IT; General & Ideas → `feature_request`, Help & Bug Report → `bug_report`; title is the first line of the post.
- Triage, assignment, and resolution are manual in [SuperAdminTicketsPanel.tsx](../../../apps/web/src/components/tickets/SuperAdminTicketsPanel.tsx) via `PATCH /api/tickets/[id]`.
- No ticket workflow exists in n8n, and no AI is applied to tickets today.

## Target Flow

```mermaid
flowchart LR
  A[Web form POST /api/tickets] --> E
  B[Telegram /ticket webhook] --> E
  E[inngest.send tickets/ai-suggestion.requested] --> F[Inngest: generate-ticket-ai-suggestion]
  F --> G[Load ticket + attachment names + similar resolved tickets]
  G --> H{Team}
  H -- HR --> R[Redact PII + pseudonymize] --> L
  H -- IT --> S[Strip emails/phones] --> L
  L[packages/ai ticketTriage JSON-schema call] --> V[Zod validate + team/category check]
  V --> P[Build coding-agent prompt from template, IT only]
  P --> D[(ticket_ai_suggestions, super-admin RLS)]
  D --> U[Super-admin panel: Copy prompt / Apply / Regenerate / Dismiss]
  U -- Apply --> T[PATCH ticket fields, audit, Telegram outbox]
```

Why Inngest rather than n8n: n8n cannot see repository context or the RLS-scoped database without new exposed endpoints, while Inngest already exists with typed events and retries. Ticket creation remains fast because the event send is fire-and-forget. (The Telegram ticket outbox no longer uses Inngest: it delivers inline after the response with `after()` in [telegram-community.ts](../../../apps/web/src/lib/telegram-community.ts), backed by the daily [telegram-ticket-sweep cron](../../../apps/web/src/app/api/cron/telegram-ticket-sweep/route.ts).)

## Suggestion Contents

| Field | IT | HR |
| --- | --- | --- |
| One-paragraph triage summary | Yes | Yes (redacted wording) |
| Suggested team, category, feature area, priority + confidence (0–1) + one-line rationale | Yes | Yes (no feature area) |
| Possible duplicates (links to open tickets) | Yes | Yes |
| Similar resolved tickets and their `resolution_summary` | Yes | Yes |
| Missing information to request from the submitter | Yes | Yes |
| Draft reply to the submitter (copy only in v1) | Yes | Yes |
| Coding-agent prompt (Copilot / Claude Code) | Yes | **Never** |

The coding-agent prompt is built by a deterministic template from the validated fields so its structure is stable:

```text
Context: SN Connect monorepo (read AGENTS.md first). Ticket <REF> (<category>, <priority>).
Problem: <summary>
Reported behavior / expected behavior / reproduction steps: <from ticket or "not provided">
Likely code: <paths from the feature-area code map + model-suggested paths that exist in the map>
Similar past fixes: <resolution summaries>
Acceptance criteria: <model output>
Validation: nearest Vitest spec, `pnpm --filter @hr-portal/web typecheck`, focused Playwright for UI changes; local Supabase only.
Do not: edit applied migrations, use the admin client without a role check, log PII.
```

## Design

### 1. Database (append-only migration, local first)

`public.ticket_ai_suggestions`

- `id`, `ticket_id` (FK, cascade), `version` int (unique with `ticket_id`), `status` (`pending` | `ready` | `failed` | `skipped`), `trigger` (`created` | `regenerate` | `sweep`).
- Suggested fields typed with the existing `ticket_team`, `ticket_category`, `ticket_feature_area`, `ticket_priority` enums; `confidence numeric`, `rationale text`.
- `summary`, `missing_information text[]`, `draft_reply`, `agent_prompt` (null for HR), `duplicate_ticket_ids uuid[]`, `similar_ticket_ids uuid[]`.
- `redaction_applied boolean`, `model`, `prompt_version`, `input_tokens`, `output_tokens`, `error_code` (no raw error text or model input is stored).
- `applied_at`, `applied_by`, `applied_fields text[]`, `dismissed_at`, `dismissed_by`, `created_at`.
- RLS enabled and forced; **SELECT for `super_admin` only**; no authenticated INSERT/UPDATE/DELETE policies. Writes come from the Inngest function and super-admin API routes with an explicit role check, using the admin client. Audit trigger `handle_audit_log`.
- Optional view or column for "latest suggestion per ticket" so the list API can show an `AI ready` badge with one query.

### 2. Trigger

- Add `'tickets/ai-suggestion.requested': { data: { ticketId: string; trigger: 'created' | 'regenerate' | 'sweep' } }` to [inngest/client.ts](../../../apps/web/src/lib/inngest/client.ts).
- Send it after a successful insert in `POST /api/tickets` and after `result.created` in the Telegram webhook (non-blocking `.catch`; it must never fail or delay the ticket save).
- Feature flag `TICKET_AI_ENABLED` (server env, default off) so the code can deploy dark.

### 3. Inngest function `generate-ticket-ai-suggestion`

- `retries: 3`, concurrency limit 2, idempotency on `ticketId + trigger` for `created`.
- Steps: `load-context` → `redact` → `call-model` → `validate` → `persist`. On final failure, write `status = 'failed'` with an `error_code`.
- Cron sweep (every 30 min) for `new` tickets created in the last 48 hours without a suggestion, which covers lost events.
- Skip tickets that are already resolved, closed, or deleted (`status = 'skipped'`).

### 4. Context assembly

- Ticket title, description, steps to reproduce, expected behavior, category, feature area, team, and attachment **file names and MIME types only** (no file contents in v1).
- Similar tickets v1: Postgres full-text search on `title || description` within the same team, top 5 open tickets (duplicates) and top 3 resolved tickets with a `resolution_summary`. A `pg_trgm` or embedding upgrade is deferred.
- Feature-area code map: a checked-in `TICKET_FEATURE_AREA_CODE_MAP` (`feature_area` → pages, API routes, components, docs). A unit test asserts every listed path exists. Graphify is not available at runtime on Vercel, so the map is static and refreshed when the graph changes materially.

### 5. Privacy and redaction

- All tickets: `stripPotentialPii` ([evaluation-sources.ts](../../../apps/web/src/lib/performance/evaluation-sources.ts); emails, phones) and `redactPersonalDetails` ([personal-details.ts](../../../apps/web/src/lib/performance/insights/personal-details.ts)) before the model call.
- HR tickets additionally: submitter and other known people pseudonymized with the [pseudonymize.ts](../../../apps/web/src/lib/performance/insights/pseudonymize.ts) approach; currency amounts, bank or account numbers, and medical-condition terms replaced with placeholders; no submitter name, department, or role is sent. For `payroll_benefits`, `leave_attendance`, and `employee_records`, only the redacted description is sent, and the draft reply stays generic.
- Similar-ticket context for HR includes only redacted `resolution_summary` text.
- Never log ticket text or model output. Log only the step name, status, `error_code`, and token counts.

### 6. Model call (`packages/ai/src/ticket-triage.ts`)

- Follows the [intake.ts](../../../packages/ai/src/intake.ts) pattern: OpenAI chat completion with a strict `json_schema`, `temperature 0.2`, and an explicit `PROMPT_VERSION`. The model comes from `TICKET_AI_MODEL` and falls back to the package default chat model.
- Schema enums mirror the database enums. The server re-validates with Zod and rejects HR/IT category mismatches (the same rule as `tickets_category_matches_team`) and any suggested code path not in the code map.
- The model is told to use only provided content and to answer `not provided` rather than inventing reproduction steps.

### 7. APIs (super-admin only, Zod-validated)

| Route | Purpose | UI classification |
| --- | --- | --- |
| `GET /api/tickets/[id]/ai-suggestion` | Latest suggestion | Query |
| `POST /api/tickets/[id]/ai-suggestion/regenerate` | New version (max 1 per minute, 5 per day per ticket) | Server-confirmed (non-deterministic, costs tokens) |
| `POST /api/tickets/[id]/ai-suggestion/apply` `{ fields: ('team'|'category'|'feature_area'|'priority')[] }` | Applies the chosen fields through the existing ticket-update logic, records `applied_*`, and audits | Server-confirmed (changes triage state, audit, and Telegram outbox) |
| `POST /api/tickets/[id]/ai-suggestion/dismiss` | Hides the card | Optimistic with rollback (owner-agnostic, deterministic, reversible) |

Add these rows to [optimistic-ui.md](../../apps/web/architecture/optimistic-ui.md) under *Tasks and support* when implementing.

### 8. UI

- In the super-admin ticket detail view, an **AI suggestion** card built from existing `@hr-portal/ui` primitives (`Card`, `Badge`, `Button`, `Textarea`), following the `reuse-existing-ui` skill.
- The card shows the summary, a suggested-versus-current table with per-field checkboxes and **Apply selected**, duplicate and similar ticket links (internal `Link`), missing information, and the draft reply with **Copy**. IT tickets also show a **Copy coding-agent prompt** button.
- States: pending (skeleton with "Analyzing…"), failed (with Regenerate), skipped, applied/dismissed metadata, and a redaction notice for HR.
- In the ticket list, a small `AI` badge when a ready suggestion exists.

## Delivery Phases

1. **Foundation (no UI):** migration, Inngest event and function, `ticket-triage.ts`, redaction, code map, triggers behind `TICKET_AI_ENABLED`.
2. **Review UI:** GET, apply, regenerate, and dismiss APIs; suggestion card; list badge; optimistic-UI doc update.
3. **Duplicates and similar tickets:** full-text matching wired into the context and the card.
4. **Deferred / later:**
   - screenshot analysis with [vision.ts](../../../packages/ai/src/vision.ts)
   - embeddings for similarity
   - HR policy RAG via `match_knowledge_embeddings` for grounded replies
   - posting the draft reply as a ticket comment
   - a private Telegram DM
   - GitHub issue creation and handoff to the Copilot coding agent

## Validation Plan

- Unit (Vitest):
  - HR redaction removes emails, phones, amounts, account numbers, and names
  - the HR path never yields `agent_prompt`
  - Zod rejects mismatched team/category and unknown code paths
  - the prompt template is rendered correctly
  - every code-map path exists
- Route tests: non-super-admin roles receive 403; apply updates only the selected fields and writes an audit record.
- Inngest function test with a mocked model: ready, failed, and skipped paths, plus idempotent re-delivery.
- Local Supabase: apply the migration with `pnpm db:migrate:local`, then a rollback-only check that admin, employee, and IT-handler sessions cannot select `ticket_ai_suggestions`.
- Playwright (`pnpm dev:web:e2e`, super-admin): suggestion card states, copy prompt, apply selected fields at 1440 px and 390 px, no console errors. Add `e2e/ticket-ai-copilot.spec.ts`.
- No latency measurement is required: generation is asynchronous, and ticket creation only adds a non-blocking event send.

## Risks and Open Questions

- **HR data leaving the system:** even redacted HR text goes to OpenAI. Confirm this is acceptable under company policy before enabling `TICKET_AI_ENABLED` for HR. Fallback: an HR-off sub-flag.
- **Screenshots** often carry the key bug evidence, and v1 ignores attachment contents.
- **Telegram tickets** have thin structure (title is the first line, no reproduction steps). Expect lower confidence and more "missing information" prompts.
- **Code-map drift:** the static map can go stale. The path-exists test catches deletions but not new areas.
- **Cost:** about 2–4k tokens per ticket on a mini model; token counts are stored per suggestion for monitoring.
