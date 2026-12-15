import { handleWatchRenewal } from '@/lib/drive-sync/renew-route';
import { isAuthorizedCronRequest } from '@/lib/storage/uhp-staging-sweep';
import { type NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 60;

/** Manual renewal (same rules as the cron; `force=1` replaces channels that are not near expiry). */
async function renew(request: NextRequest): Promise<NextResponse> {
  const secret = process.env.GOOGLE_DRIVE_WATCH_RENEW_SECRET ?? process.env.CRON_SECRET;
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), secret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return handleWatchRenewal(new URL(request.url).searchParams, { always: false });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  return renew(request);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  return renew(request);
}
