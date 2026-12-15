import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { DRIVE_REQUEST_TIMEOUT_MS, type DriveClient, googleErrorStatus } from './google';

/** Drive caps a files.watch channel at one day; renewal always asks for the maximum. */
export const WATCH_MAX_HOURS = 24;
/** Manual renewal (without force) keeps a channel with more than this left. */
export const RENEW_MARGIN_MS = 6 * 60 * 60 * 1000;
/** Per-file renewal lease, so two overlapping renewals never register two channels. */
export const RENEW_LEASE_SECONDS = 120;
const MAX_PENDING_STOPS = 20;

export const CHANNELS_TABLE = 'drive_watch_channels';

export interface PendingStop {
  id: string;
  resourceId: string;
}

export interface StoredChannel {
  file_id: string;
  channel_id: string | null;
  resource_id: string | null;
  expires_at: string | null;
  pending_stops?: unknown;
}

export type RenewOutcome =
  | { fileId: string; action: 'kept'; expiresAt: string }
  | { fileId: string; action: 'busy' }
  | {
      fileId: string;
      action: 'renewed';
      expiresAt: string;
      stopped: number;
      stopsPending: number;
    }
  | { fileId: string; action: 'failed'; code: string };

/** True when the stored channel is missing, incomplete, or expires within the margin. */
export function needsRenewal(channel: StoredChannel | null, now: Date): boolean {
  if (!(channel?.channel_id && channel.resource_id && channel.expires_at)) return true;
  const expires = Date.parse(channel.expires_at);
  if (Number.isNaN(expires)) return true;
  return expires - now.getTime() <= RENEW_MARGIN_MS;
}

/** Channel ids are at most 64 characters for Drive; a UUID keeps them short and unguessable. */
export function newChannelId(): string {
  return `dw-${randomUUID()}`;
}

function parsePendingStops(value: unknown): PendingStop[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { id, resourceId } = entry as Record<string, unknown>;
    return typeof id === 'string' && typeof resourceId === 'string' ? [{ id, resourceId }] : [];
  });
}

/** True when the channel is stopped or already gone (404). */
async function stopChannel(drive: DriveClient, channel: PendingStop): Promise<boolean> {
  try {
    await drive.channels.stop(
      { requestBody: { id: channel.id, resourceId: channel.resourceId } },
      { timeout: DRIVE_REQUEST_TIMEOUT_MS }
    );
    return true;
  } catch (error) {
    return googleErrorStatus(error) === 404;
  }
}

async function releaseLease(admin: SupabaseClient, fileId: string): Promise<void> {
  await admin.from(CHANNELS_TABLE).update({ renewal_claimed_until: null }).eq('file_id', fileId);
}

async function renewOne({
  admin,
  drive,
  fileId,
  current,
  webhookAddress,
  webhookToken,
  now,
}: {
  admin: SupabaseClient;
  drive: DriveClient;
  fileId: string;
  current: StoredChannel | null;
  webhookAddress: string;
  webhookToken: string;
  now: Date;
}): Promise<RenewOutcome> {
  let registered: { channelId: string; resourceId: string; expiresAt: string };
  try {
    const channelId = newChannelId();
    const response = await drive.files.watch(
      {
        fileId,
        supportsAllDrives: true,
        requestBody: {
          id: channelId,
          type: 'web_hook',
          address: webhookAddress,
          token: webhookToken,
          expiration: String(now.getTime() + WATCH_MAX_HOURS * 60 * 60 * 1000),
        },
      },
      { timeout: DRIVE_REQUEST_TIMEOUT_MS }
    );
    const resourceId = response.data.resourceId;
    const expiration = Number(response.data.expiration);
    if (!resourceId || !Number.isFinite(expiration)) throw new Error('incomplete watch response');
    registered = { channelId, resourceId, expiresAt: new Date(expiration).toISOString() };
  } catch (watchError) {
    const status = googleErrorStatus(watchError);
    return { fileId, action: 'failed', code: status ? `google_${status}` : 'watch_failed' };
  }

  // Accepted: a crash between the watch call above and the store below orphans the new channel;
  // the webhook rejects it (not the stored channel) and Google expires it within 24 hours.

  // Everything to stop after the switch: earlier failed stops and the previous channel.
  const toStop = parsePendingStops(current?.pending_stops);
  if (current?.channel_id && current.resource_id)
    toStop.push({ id: current.channel_id, resourceId: current.resource_id });

  // Store first: the webhook accepts the new channel and rejects the old one from here on.
  const { error: storeError } = await admin
    .from(CHANNELS_TABLE)
    .update({
      channel_id: registered.channelId,
      resource_id: registered.resourceId,
      expires_at: registered.expiresAt,
      last_message_number: 0,
      pending_stops: toStop.slice(-MAX_PENDING_STOPS),
      updated_at: now.toISOString(),
    })
    .eq('file_id', fileId);
  if (storeError) {
    // Not stored, so the webhook would ignore it: stop it rather than leak it.
    await stopChannel(drive, { id: registered.channelId, resourceId: registered.resourceId });
    return { fileId, action: 'failed', code: 'store_failed' };
  }

  const stillPending: PendingStop[] = [];
  for (const channel of toStop) {
    if (!(await stopChannel(drive, channel))) stillPending.push(channel);
  }
  await admin
    .from(CHANNELS_TABLE)
    .update({ pending_stops: stillPending.slice(-MAX_PENDING_STOPS) })
    .eq('file_id', fileId);

  return {
    fileId,
    action: 'renewed',
    expiresAt: registered.expiresAt,
    stopped: toStop.length - stillPending.length,
    stopsPending: stillPending.length,
  };
}

/**
 * Renews the push channel per file under a per-file lease. `always` (the daily cron) renews every
 * file; otherwise only channels within RENEW_MARGIN_MS of expiry. The new channel is stored before
 * the old one is stopped; a failed stop is kept and retried on the next run.
 */
export async function renewDriveWatches({
  admin,
  drive,
  fileIds,
  webhookAddress,
  webhookToken,
  always,
  now = new Date(),
}: {
  admin: SupabaseClient;
  drive: DriveClient;
  fileIds: string[];
  webhookAddress: string;
  webhookToken: string;
  always: boolean;
  now?: Date;
}): Promise<RenewOutcome[]> {
  const outcomes: RenewOutcome[] = [];
  for (const fileId of fileIds) {
    const { data: claimed, error: claimError } = await admin.rpc('claim_drive_channel_renewal', {
      p_file_id: fileId,
      p_lease_seconds: RENEW_LEASE_SECONDS,
    });
    if (claimError) {
      outcomes.push({ fileId, action: 'failed', code: 'claim_failed' });
      continue;
    }
    if (claimed !== true) {
      outcomes.push({ fileId, action: 'busy' });
      continue;
    }
    try {
      const { data, error } = await admin
        .from(CHANNELS_TABLE)
        .select('file_id, channel_id, resource_id, expires_at, pending_stops')
        .eq('file_id', fileId)
        .maybeSingle();
      if (error) {
        outcomes.push({ fileId, action: 'failed', code: 'read_failed' });
        continue;
      }
      const current = (data as StoredChannel | null) ?? null;
      if (!always && !needsRenewal(current, now) && current?.expires_at) {
        outcomes.push({ fileId, action: 'kept', expiresAt: current.expires_at });
        continue;
      }
      outcomes.push(
        await renewOne({ admin, drive, fileId, current, webhookAddress, webhookToken, now })
      );
    } finally {
      await releaseLease(admin, fileId);
    }
  }
  return outcomes;
}

export type NotificationVerdict = 'accepted' | 'stale_channel' | 'duplicate' | 'expired';

export interface DriveNotification {
  channelId: string;
  resourceId: string;
  messageNumber: number;
}

/** Read-only: is this notification from the stored, unexpired channel, with a new number? */
export async function checkNotification(
  admin: SupabaseClient,
  notification: DriveNotification
): Promise<{ verdict: NotificationVerdict; fileId: string | null }> {
  const { data, error } = await admin.rpc('drive_channel_check', {
    p_channel_id: notification.channelId,
    p_resource_id: notification.resourceId,
    p_message_number: notification.messageNumber,
  });
  if (error) throw new Error('drive_channel_check failed');
  const row = (data as Array<{ file_id: string; verdict: string }> | null)?.[0];
  if (!row) return { verdict: 'stale_channel', fileId: null };
  const verdict: NotificationVerdict =
    row.verdict === 'accepted' || row.verdict === 'duplicate' || row.verdict === 'expired'
      ? row.verdict
      : 'stale_channel';
  return { verdict, fileId: row.file_id };
}

/** After the sync is queued: advance the cursor (only if still unexpired and still lower). */
export async function advanceNotification(
  admin: SupabaseClient,
  notification: DriveNotification
): Promise<boolean> {
  const { data, error } = await admin.rpc('drive_channel_advance', {
    p_channel_id: notification.channelId,
    p_resource_id: notification.resourceId,
    p_message_number: notification.messageNumber,
  });
  if (error) throw new Error('drive_channel_advance failed');
  return data === true;
}
