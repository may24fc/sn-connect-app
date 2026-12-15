// Usage: node scripts/drive/register-drive-watch.mjs
//
// Registers push channels for every Doc in GOOGLE_DRIVE_WATCH_FILE_IDS by calling the app's
// POST /api/internal/renew-drive-watches?force=1, which stores each channel and stops the
// previous one. Channels are no longer registered from this script: an unstored channel is
// ignored by the webhook. To watch another Doc, add it to GOOGLE_DRIVE_WATCH_FILE_IDS first.
// Needs WEBHOOK_BASE_URL (public https:// app URL) and GOOGLE_DRIVE_WATCH_RENEW_SECRET or
// CRON_SECRET, loaded from apps/web/.env.local.

import { loadWebEnv, renewThroughApp } from './_drive-watch-utils.mjs';

loadWebEnv();
if (process.argv.length > 2) {
  console.error(
    'Per-file arguments are no longer supported; the app watches GOOGLE_DRIVE_WATCH_FILE_IDS.'
  );
  process.exit(1);
}
await renewThroughApp({ force: true });
