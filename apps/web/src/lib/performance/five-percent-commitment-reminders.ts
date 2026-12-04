import { listPerformanceAudience } from '@/app/api/performance/_lib';
import { createNotificationsForUsers } from '@/lib/notifications/create-notification';
import {
  COMMITMENTS_PAGE_LINK,
  COMMITMENT_COLUMNS,
  type CommitmentReminderTarget,
  type ReminderCandidate,
  getCommitmentTrackingStartMonth,
  getManilaDateParts,
  selectCommitmentReminderTargets,
} from '@/lib/performance/five-percent-commitments';
import type { createSupabaseAdminClient } from '@/lib/supabase/server';

type SupabaseAdmin = ReturnType<typeof createSupabaseAdminClient>;

/** Reminders run Monday and Thursday, so a 20-hour window only blocks retries of the same run. */
const REMINDER_DEDUPE_WINDOW_HOURS = 20;

export async function loadCommitmentReminderTargets(
  supabaseAdmin: SupabaseAdmin,
  now: Date
): Promise<Array<CommitmentReminderTarget>> {
  const trackingStartMonth = getCommitmentTrackingStartMonth();

  const [{ data, error }, audience] = await Promise.all([
    supabaseAdmin
      .from('five_percent_reflections')
      .select(COMMITMENT_COLUMNS)
      .is('deleted_at', null)
      .gte('month_key', trackingStartMonth)
      .returns<Array<ReminderCandidate>>(),
    listPerformanceAudience(supabaseAdmin),
  ]);

  if (error) {
    throw new Error(`Failed to load 5% reflection commitments: ${error.message}`);
  }

  return selectCommitmentReminderTargets(
    data ?? [],
    new Set(audience.map((member) => member.userId)),
    now,
    trackingStartMonth
  );
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function buildCommitmentReminderMessage(
  target: Pick<CommitmentReminderTarget, 'openCount' | 'overdueCount'>
): string {
  if (target.overdueCount > 0) {
    const overdue = `${plural(target.overdueCount, 'commitment')} from your 5% Reflection ${target.overdueCount === 1 ? 'is' : 'are'} past due`;
    return `${overdue}. Mark ${target.overdueCount === 1 ? 'it' : 'them'} done, or add a short reason why ${target.overdueCount === 1 ? 'it' : 'they'} didn't happen.`;
  }
  return `You still have ${plural(target.openCount, 'open commitment')} from your 5% Reflection. Revisit your goals and tick off anything you have finished.`;
}

/**
 * Sends one in-app reminder per person (plus email/Telegram when they opted in).
 * People with the same message are notified in one batch.
 */
export async function sendCommitmentReminders(
  targets: Array<CommitmentReminderTarget>,
  now: Date
): Promise<number> {
  const { dateKey } = getManilaDateParts(now);
  const groups = new Map<string, { target: CommitmentReminderTarget; userIds: Array<string> }>();

  for (const target of targets) {
    const message = buildCommitmentReminderMessage(target);
    const group = groups.get(message) ?? { target, userIds: [] };
    group.userIds.push(target.userId);
    groups.set(message, group);
  }

  for (const [message, { target, userIds }] of groups) {
    await createNotificationsForUsers(userIds, {
      type: 'reminder',
      title:
        target.overdueCount > 0
          ? 'Some 5% Reflection commitments are past due'
          : 'Check in on your 5% Reflection commitments',
      message,
      link: COMMITMENTS_PAGE_LINK,
      metadata: { kind: 'five_percent_commitments' },
      dedupeKey: `five-percent-commitment-reminder:${dateKey}`,
      dedupeWindowHours: REMINDER_DEDUPE_WINDOW_HOURS,
    });
  }

  return targets.length;
}
