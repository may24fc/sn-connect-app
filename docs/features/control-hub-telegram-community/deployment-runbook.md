# Control Hub Telegram Community Deployment Runbook

Production rollout is not part of the local implementation. Use this runbook only after explicit production approval.

## Prerequisites

- Create a dedicated Control Hub Forum bot and add it to the Telegram Forum. Keep the existing notification/linking bot and its n8n `Control Hub Notifications` credential unchanged.
- Allow it to read forum messages and send messages in General & Ideas, Help & Bug Report, Ticket Progress Feed, and Community Highlights. If Telegram privacy mode prevents replied-to command context from reaching the webhook, update the BotFather group privacy setting deliberately and document the change.
- Keep ticket-title visibility in mind: titles are public in Ticket Progress Feed; descriptions, people, comments, attachments, and assignments are never posted. A resolution summary is posted only when the resolver ticks **Share resolution summary in the Telegram forum** while resolving an IT ticket; it then appears in the Resolved feed post and, for forum-created tickets, as a reply to the original post.
- Set `TELEGRAM_COMMUNITY_BOT_TOKEN`, `TELEGRAM_COMMUNITY_BOT_USERNAME`, a strong `TELEGRAM_COMMUNITY_WEBHOOK_SECRET`, and `CRON_SECRET` in the production web project. Do not overwrite the existing `TELEGRAM_BOT_*` variables.

## Topic discovery and environment

1. Deploy the database and application changes, including the dedicated `/api/webhooks/telegram-community` endpoint.
2. Register the dedicated community bot webhook with Telegram using `TELEGRAM_COMMUNITY_WEBHOOK_SECRET`.
3. Link an admin or super-admin Telegram account through the existing Control Hub Settings bot. Telegram user IDs are shared across bots, so the community bot can use the normalized account link.
4. In each forum topic, send `/topicid` and record the returned chat/topic values. This diagnostic intentionally works before the community chat ID is configured, but only for linked admins and super-admins.
5. Configure:
   - `TELEGRAM_COMMUNITY_CHAT_ID`
   - `TELEGRAM_GENERAL_IDEAS_TOPIC_ID` only when General & Ideas is a separately created topic. Delete this variable when General & Ideas is the renamed default General topic and `/topicid` reports `none`.
   - `TELEGRAM_HELP_BUG_TOPIC_ID`
   - `TELEGRAM_TICKET_PROGRESS_TOPIC_ID`
   - `TELEGRAM_COMMUNITY_HIGHLIGHTS_TOPIC_ID`
6. Redeploy after environment changes.

## Smoke test

- Link one employee and one admin account.
- In General & Ideas, have the linked employee reply `/ticket` to their own text post. Confirm one feature-request ticket is created and a Created milestone appears in Ticket Progress Feed.
- Repeat `/ticket` on the same source post and confirm the existing reference is returned without a duplicate.
- In Help & Bug Report, have the linked admin convert another linked employee’s post and confirm the original author remains the submitter.
- Exercise Assigned, In progress, Waiting on user, Resolved, and Closed and confirm only the public-safe fields appear.
- Have HR review a weekly draft, approve it, and publish it. Separately verify a three-category monthly draft.
- Inspect the forum posts directly for names or content that should remain private.

## Operations and troubleshooting

- Ticket progress posts do not use Inngest. A ticket save delivers that ticket's pending rows inline after the response (`after()`, at most 3 rows within 20 s, 10 per user per minute). Every send also draws on a shared bot budget of 20 per minute. Over either budget, rows stay `pending` with no attempt charged.
- The daily Vercel cron `/api/cron/telegram-ticket-sweep` (22:00 UTC, `CRON_SECRET`) is the backstop. It first returns rows stuck in `sending` for 15 minutes (by `updated_at`) to `failed` with `last_error = stalled_in_sending`, then retries up to 50 `pending`/`failed` rows with fewer than 8 attempts, oldest first. It starts no row after 35 s of its 60 s limit. A recovered row may be posted twice if the lost send had reached Telegram; that is preferred over losing it.
- Automatic paths stop at 8 attempts. A Telegram 429 (`telegram_rate_limited`) refunds its attempt and skips that chat for the rest of the run; rows for other chats still go out. A row that cannot be routed (`unroutable_event`) is charged one attempt per run, so it ages out. When the bot token, forum chat or progress topic is missing, every path exits without touching rows (`not_configured`).
- `last_error` holds a fixed code only (`telegram_http_4xx`, `telegram_http_5xx`, `telegram_rate_limited`, `telegram_timeout`, `telegram_network`, `stalled_in_sending`, `unroutable_event`), never Telegram's response text.
- A super-admin may retry a `failed` row, including one past 8 attempts, through `POST /api/admin/telegram-ticket-deliveries/<id>/retry`. It claims and sends in one step. `409` means the row is not `failed` or is already being handled; a `500` with code `sent_unrecorded` means the post went out but was not recorded, so do not retry it; a `500` with code `outcome_unrecorded` means the result could not be saved and the row will be recovered automatically within a day, so do not retry yet.
- Recognition periods record `status`, `last_error`, reviewer, publisher, and Telegram message ID. A failed period must be reviewed/approved again before an explicit retry.
- `publishing` and `sending` are claim states that prevent concurrent duplicate sends. The ticket sweep recovers a `sending` row after 15 minutes; investigate a long-lived recognition `publishing` claim before changing it manually.
- If `/ticket` is ignored, verify the webhook secret, forum chat ID, topic ID, bot privacy mode, and both users’ `telegram_account_links` rows.
- Do not paste client details, performance answers, ticket descriptions, or negative employee information into edited public recognition copy.

## Rollback

1. Remove the five forum environment variables or remove the bot’s forum posting permission to stop new public delivery while retaining records.
2. Disable the two recognition Vercel cron entries if scheduled generation/publication must stop.
3. Keep the outbox and recognition tables for audit and recovery; do not delete them during an operational rollback.
4. Revert the application deployment. Apply database down changes only through a separately reviewed migration because the tables contain audit and idempotency state.

## Pilot

Run a one-week pilot with a small member group. Review unauthorized commands, duplicate attempts, failed deliveries, conversion counts, skipped/unapproved recognition periods, public-field redaction, and HR feedback before broadening access.
