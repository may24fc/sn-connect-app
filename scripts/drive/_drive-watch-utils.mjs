import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { google } from 'googleapis';

export function loadWebEnv() {
  try {
    const __dir = dirname(fileURLToPath(import.meta.url));
    const envPath = resolve(__dir, '../apps/web/.env.local');
    const lines = readFileSync(envPath, 'utf8').split('\n');

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;

      const key = trimmed.slice(0, eqIdx).trim();
      const raw = trimmed.slice(eqIdx + 1).trim();
      let value;

      if (raw.startsWith('"') || raw.startsWith("'")) {
        const quote = raw[0];
        const closingIdx = raw.indexOf(quote, 1);
        value = closingIdx !== -1 ? raw.slice(1, closingIdx) : raw.slice(1);
      } else {
        const commentIdx = raw.search(/ #/);
        value = commentIdx !== -1 ? raw.slice(0, commentIdx).trim() : raw.trim();
      }

      if (!(key in process.env)) {
        process.env[key] = value;
      }
    }
  } catch {
    // .env.local not found — rely on shell env vars.
  }
}

export function getDriveClient() {
  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      private_key: process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    },
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  });

  return google.drive({ version: 'v3', auth });
}

/**
 * Renews the configured Drive watches through the app's own route, which stores each channel in
 * drive_watch_channels and stops the previous one. Registering a channel directly from a script
 * would not be stored, so the webhook would ignore it and the old channel would never be stopped.
 * Prints counts only.
 */
export async function renewThroughApp({ force }) {
  const baseUrl = process.env.WEBHOOK_BASE_URL?.trim().replace(/\/$/, '');
  const secret = process.env.GOOGLE_DRIVE_WATCH_RENEW_SECRET ?? process.env.CRON_SECRET;
  if (!baseUrl?.startsWith('https://')) {
    console.error('drive_watch_failed: WEBHOOK_BASE_URL must be the public https:// app URL.');
    process.exit(1);
  }
  if (!secret) {
    console.error('drive_watch_failed: set GOOGLE_DRIVE_WATCH_RENEW_SECRET or CRON_SECRET.');
    process.exit(1);
  }
  let response;
  try {
    response = await fetch(
      `${baseUrl}/api/internal/renew-drive-watches${force ? '?force=1' : ''}`,
      { method: 'POST', headers: { authorization: `Bearer ${secret}` } }
    );
  } catch {
    console.error('drive_watch_failed: network_error');
    process.exit(1);
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const counts = body && typeof body === 'object' ? body : {};
  console.log(
    JSON.stringify({
      status: response.status,
      renewed: counts.renewed ?? null,
      kept: counts.kept ?? null,
      busy: counts.busy ?? null,
      failed: counts.failed ?? null,
    })
  );
  if (!response.ok) process.exit(1);
}
