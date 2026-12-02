---
name: verify-production
description: "Use when asked to verify, confirm, smoke-test, or check that a change works or is live in production for SN Connect (Control Hub / public site), or how sure we are that a fix works on prod. Performs only harmless, read-only checks: live deployment identity, unauthenticated route probes, linked migration status, and explicitly approved read-only data checks. Triggers: verify on prod, is it live, did the fix deploy, check production, smoke test prod, confirm in production."
argument-hint: "Commit(s) or ticket(s) to verify and the behavior each change should have in production"
user-invocable: true
disable-model-invocation: false
---

# Verify Production (Read-Only)

Prove what is actually live in production and how far each change has been verified there, without changing production. Every check in this skill must be **harmless**: it must not create, update, or delete data, send messages or notifications, trigger jobs, or authenticate as a real person.

## Safety Contract

| Tier | Allowed | Approval |
| --- | --- | --- |
| 0 — Public | `deploy` and `probe` commands of the helper, `gh` read-only status queries, `pnpm exec supabase migration list --linked` | None; safe after any deployment |
| 1 — Read-only data | Helper `count` and `select` commands (GET/HEAD to PostgREST, no `*`, ≤ 20 rows, sensitive columns refused), read-only Storage downloads into the session folder | The user must explicitly approve read-only production data access in the current session; then pass `--approved` |
| Forbidden | Any POST/PATCH/PUT/DELETE to the production app or database; RPCs; inserts or test records; `supabase db push` outside the build-fix-commit-push Migration Gate; Telegram, email, or Inngest triggers; signing in as a real user; printing keys, tokens, or personal data | Never; ask the user to perform the action themselves if it is required |

- Load production credentials only from `apps/web/.env.local.prodops` through the helper, which aborts unless the URL targets the production project `tccdupkjmwwxcvpqnpeb`. Never echo the environment file.
- Prefer `count` over `select`. Select identifiers, codes, statuses, and timestamps, not names or free text. Never log personal, payroll, bank, medical, or credential data.
- Never target staging unless the user explicitly asks.

## Helper

`pnpm verify:prod <command>` runs [`scripts/production/verify-prod-readonly.mjs`](../../../scripts/production/verify-prod-readonly.mjs). It issues only GET/HEAD requests and has no Supabase client, so it has no write path.

```powershell
pnpm verify:prod deploy                                     # live deployment ID + build time
pnpm verify:prod live <commit-sha>                          # is this commit's portal deployment the live one?
pnpm verify:prod probe /api/new/route --expect 401          # unauthenticated GET; proves the route is deployed
pnpm verify:prod count marketing_platforms --eq code=tiktok --approved
pnpm verify:prod select marketing_platforms --columns code,is_active --eq code=tiktok --approved
```

## Workflow

1. **List the claims.** For each commit or ticket, write the production behavior that should now be true (for example, "the LinkedIn tab exists" or "attachment links redirect through the stable route").
2. **Prove the live commit.** Run `pnpm verify:prod live <sha>` for the newest commit that contains the change. It compares the live `version.json` deployment ID with the portal Vercel status recorded on that commit, using a read-only `gh api` call. If it is not the live deployment, check a newer commit or wait once if that deployment is still pending. Repository policy is not to wait on Vercel during ordinary delivery, so do this check only when production verification is requested.
3. **Prove the code paths exist.** For new or changed API routes, run `probe` with a syntactically valid but random identifier and expect the unauthenticated status (usually `401`); `404` means the route is not deployed. Never probe in a way that could mutate state.
4. **Prove the schema.** For migrations, confirm `pnpm exec supabase migration list --linked` shows the version in both columns and record the migration workflow run ID.
5. **Prove data-dependent behavior (Tier 1 only).** With approval, confirm seeded or derived data with `count` (for example, platform rows created on first use). If the data appears only after a user action, report it as pending rather than creating it.
6. **Leave user-only checks to the user.** Authenticated UI flows, Telegram posts, and anything that sends or writes must be verified by the user or by a Tier-0-safe observation. Give them exact steps and what they should see.
7. **Report a confidence table.** For each claim, state its status and evidence:
   - **Verified in production** — the evidence is a production observation.
   - **Deployed, verified locally** — the live commit is proven; behavior was proven by local tests or browser checks.
   - **Unverified** — say why, and what would verify it.

   Do not describe a change as working in production without production evidence for that specific claim.
8. **Record it.** Add the verification evidence (date, deployment ID, commands, results) to the owning feature's `task-tracker.md`.
