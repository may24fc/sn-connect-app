import { handleWatchRenewal } from '@/lib/drive-sync/renew-route';
import { isAuthorizedCronRequest } from '@/lib/storage/uhp-staging-sweep';
import { type NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 60;

/** Daily: renews every watched Doc's push channel (24 h, Drive's maximum) and stops the old one. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return handleWatchRenewal(new URL(request.url).searchParams, { always: true });
}
