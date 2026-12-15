import { timingSafeEqual } from 'node:crypto';
import { advanceNotification, checkNotification } from '@/lib/drive-sync/channels';
import { inngest } from '@/lib/inngest/client';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';

/** Drive push notification headers. Drive sends no body for files.watch notifications. */
const notificationHeaders = z.object({
  state: z.enum(['sync', 'update', 'change', 'add', 'remove', 'trash', 'untrash']),
  channelId: z.string().min(1).max(64),
  resourceId: z.string().min(1).max(256),
  messageNumber: z
    .string()
    .regex(/^\d{1,15}$/)
    .transform(Number),
  changed: z.string().max(256).nullable(),
});

function tokenMatches(received: string | null, expected: string): boolean {
  if (!(expected && received)) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

/**
 * Content edits change the indexed text, and trash/remove/untrash change whether it may be served
 * (the sync takes a trashed Doc out of search). Comment, permission and property updates do not.
 */
function isContentChange(state: string, changed: string | null): boolean {
  if (state === 'change' || state === 'trash' || state === 'remove' || state === 'untrash')
    return true;
  if (state !== 'update') return false;
  if (!changed) return true;
  return changed.split(',').some((part) => part.trim() === 'content');
}

/** One acknowledgement for every authenticated outcome, so responses reveal nothing. */
function acknowledged(): NextResponse {
  return NextResponse.json({ ok: true });
}

/**
 * Order: authenticate, validate, check the notification against the stored channel (read-only),
 * queue the sync, and only then advance the message-number cursor. If queueing fails the
 * response is 5xx and Drive redelivers; a repeated send is harmless (same event id, and the
 * sync is debounced per file).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const expectedToken = process.env.GOOGLE_DRIVE_WEBHOOK_TOKEN ?? '';
  if (!tokenMatches(request.headers.get('x-goog-channel-token'), expectedToken)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const parsed = notificationHeaders.safeParse({
    state: request.headers.get('x-goog-resource-state'),
    channelId: request.headers.get('x-goog-channel-id'),
    resourceId: request.headers.get('x-goog-resource-id'),
    messageNumber: request.headers.get('x-goog-message-number'),
    changed: request.headers.get('x-goog-changed'),
  });
  if (!parsed.success) return acknowledged();
  const notification = parsed.data;
  if (!isContentChange(notification.state, notification.changed)) return acknowledged();

  const admin = createSupabaseAdminClient();
  let fileId: string;
  try {
    const check = await checkNotification(admin, notification);
    if (check.verdict !== 'accepted' || !check.fileId) return acknowledged();
    fileId = check.fileId;
  } catch {
    console.error('[webhooks/drive] channel check failed');
    return NextResponse.json({ error: 'Temporarily unavailable' }, { status: 503 });
  }

  try {
    // Accepted: two concurrent deliveries can both pass the check and send; the debounce per file
    // coalesces them into one run.
    await inngest.send({
      // Inngest drops a repeated event id within 24 hours.
      id: `drive-push:${notification.channelId}:${notification.messageNumber}`,
      name: 'drive/document.updated',
      data: { fileId, trigger: 'push' },
    });
  } catch {
    console.error('[webhooks/drive] dispatch failed');
    return NextResponse.json({ error: 'Temporarily unavailable' }, { status: 503 });
  }

  try {
    await advanceNotification(admin, notification);
  } catch {
    // Queued already; a redelivery would only repeat a deduplicated send.
    console.error('[webhooks/drive] cursor not advanced');
  }
  return acknowledged();
}
