import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { renewDriveWatches } from './channels';
import { createDriveClient, parseWatchFileIds } from './google';

const renewQuery = z.object({ force: z.enum(['1', 'true', '0', 'false']).nullable() });

/** Public HTTPS base for the webhook: WEBHOOK_BASE_URL, then NEXT_PUBLIC_SITE_URL, then APP_URL. */
export function resolveWebhookAddress(): string | null {
  for (const candidate of [
    process.env.WEBHOOK_BASE_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.APP_URL,
  ]) {
    const base = candidate?.trim().replace(/\/$/, '');
    if (base) return base.startsWith('https://') ? `${base}/api/webhooks/drive` : null;
  }
  return null;
}

/**
 * Shared body of /api/cron/drive-watch-renew and /api/internal/renew-drive-watches (callers
 * authenticate first). Channels last at most 24 h (Drive's limit for files) and Vercel Hobby runs
 * the cron once a day, so the cron renews every Doc on every run (`always`); a gap from cron
 * jitter is covered by the daily poll. The manual route renews only channels within 6 h of
 * expiry unless `force=1`. The new channel is stored before the old one is stopped.
 */
export async function handleWatchRenewal(
  searchParams: URLSearchParams,
  options: { always: boolean }
): Promise<NextResponse> {
  const parsed = renewQuery.safeParse({ force: searchParams.get('force') });
  if (!parsed.success) return NextResponse.json({ error: 'Invalid query' }, { status: 400 });
  const always = options.always || parsed.data.force === '1' || parsed.data.force === 'true';

  const fileIds = parseWatchFileIds(process.env.GOOGLE_DRIVE_WATCH_FILE_IDS);
  if (fileIds.length === 0) {
    return NextResponse.json(
      { error: 'GOOGLE_DRIVE_WATCH_FILE_IDS is not configured' },
      { status: 503 }
    );
  }
  const webhookToken = process.env.GOOGLE_DRIVE_WEBHOOK_TOKEN?.trim();
  if (!webhookToken) {
    return NextResponse.json(
      { error: 'GOOGLE_DRIVE_WEBHOOK_TOKEN is not configured' },
      { status: 503 }
    );
  }
  const webhookAddress = resolveWebhookAddress();
  if (!webhookAddress) {
    return NextResponse.json(
      { error: 'An HTTPS webhook base URL is not configured' },
      { status: 503 }
    );
  }

  try {
    const results = await renewDriveWatches({
      admin: createSupabaseAdminClient(),
      drive: createDriveClient(),
      fileIds,
      webhookAddress,
      webhookToken,
      always,
    });
    const failed = results.filter((result) => result.action === 'failed').length;
    const status = failed === 0 ? 200 : failed < results.length ? 207 : 502;
    return NextResponse.json(
      {
        ok: failed === 0,
        renewed: results.filter((result) => result.action === 'renewed').length,
        kept: results.filter((result) => result.action === 'kept').length,
        busy: results.filter((result) => result.action === 'busy').length,
        failed,
        results,
      },
      { status }
    );
  } catch (error) {
    const code = error instanceof Error ? error.name : 'unknown';
    console.error('[drive-watch-renew] failed', { code });
    return NextResponse.json({ error: 'Failed to renew Google Drive watches' }, { status: 500 });
  }
}
