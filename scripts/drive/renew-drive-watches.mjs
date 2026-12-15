// Usage: node scripts/drive/renew-drive-watches.mjs [--force]
//
// Renews push channels for GOOGLE_DRIVE_WATCH_FILE_IDS through the app's
// POST /api/internal/renew-drive-watches (channels within 6 h of expiry, or all with --force).
// The route stores each channel and stops the previous one. Needs WEBHOOK_BASE_URL (public
// https:// app URL) and GOOGLE_DRIVE_WATCH_RENEW_SECRET or CRON_SECRET, loaded from
// apps/web/.env.local.

import { loadWebEnv, renewThroughApp } from './_drive-watch-utils.mjs';

loadWebEnv();
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--force')) {
  console.error(
    'Only --force is supported; the app renews the Docs in GOOGLE_DRIVE_WATCH_FILE_IDS.'
  );
  process.exit(1);
}
await renewThroughApp({ force: args.includes('--force') });
