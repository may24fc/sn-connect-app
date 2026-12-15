import {
  type TelegramCommunityUpdate,
  handleTelegramCommunityUpdate,
} from '@/lib/telegram-community-webhook';
import { NextResponse } from 'next/server';

/** Leaves room for the inline Telegram delivery `after()` task (20 s budget). */
export const maxDuration = 30;

function authorizeCommunityWebhook(secretHeader: string | null) {
  const expectedSecret = process.env.TELEGRAM_COMMUNITY_WEBHOOK_SECRET?.trim();
  if (!expectedSecret) return { ok: false as const, status: 503 };
  if (secretHeader !== expectedSecret) return { ok: false as const, status: 401 };
  return { ok: true as const };
}

export async function POST(request: Request) {
  const authorization = authorizeCommunityWebhook(
    request.headers.get('x-telegram-bot-api-secret-token')
  );
  if (!authorization.ok) {
    return NextResponse.json(
      {
        error:
          authorization.status === 503
            ? 'Telegram Community webhook is not configured'
            : 'Invalid webhook secret',
      },
      { status: authorization.status }
    );
  }

  try {
    const update = (await request.json().catch(() => null)) as TelegramCommunityUpdate | null;
    if (!update) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    await handleTelegramCommunityUpdate(update);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('[Telegram Community] Webhook processing failed:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
