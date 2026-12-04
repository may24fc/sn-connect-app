import { listPerformanceAudience } from '@/app/api/performance/_lib';
import { createNotificationsForUsers } from '@/lib/notifications/create-notification';
import {
  COMMITMENTS_PAGE_LINK,
  COMMITMENT_COLUMNS,
  type CommitmentReminderTarget,
  type ReminderCandidate,
  formatCommitmentMonth,
  getManilaDateParts,
  previousMonthKey,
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
  const oldestMonthKey = previousMonthKey(getManilaDateParts(now).monthKey);

  const [{ data, error }, audience] = await Promise.all([
    supabaseAdmin
      .from('five_percent_reflections')
      .select(COMMITMENT_COLUMNS)
      .is('deleted_at', null)
      .gte('month_key', oldestMonthKey)
      .returns<Array<ReminderCandidate>>(),
    listPerformanceAudience(supabaseAdmin),
  ]);

  if (error) {
    throw new Error(`Failed to load 5% reflection commitments: ${error.message}`);
  }

  return selectCommitmentReminderTargets(
    data ?? [],
    new Set(audience.map((member) => member.userId)),
    now
  );
}

export function buildCommitmentReminderMessage(
  target: Pick<CommitmentReminderTarget, 'monthKey' | 'openCount'>
): string {
  const reflection = `your ${formatCommitmentMonth(target.monthKey)} 5% Reflection`;
  if (target.openCount >= 3) {
    return `None of the 3 commitments from ${reflection} are ticked off yet. Revisit your goals and take one small step today.`;
  }
  const noun = target.openCount === 1 ? 'commitment' : 'commitments';
  return `You still have ${target.openCount} open ${noun} from ${reflection}. Revisit your goals and tick off anything you have finished.`;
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
    const key = `${target.monthKey}:${target.openCount}`;
    const group = groups.get(key) ?? { target, userIds: [] };
    group.userIds.push(target.userId);
    groups.set(key, group);
  }

  for (const { target, userIds } of groups.values()) {
    await createNotificationsForUsers(userIds, {
      type: 'reminder',
      title: 'Check in on your 5% Reflection commitments',
      message: buildCommitmentReminderMessage(target),
      link: COMMITMENTS_PAGE_LINK,
      metadata: { kind: 'five_percent_commitments', monthKey: target.monthKey },
      dedupeKey: `five-percent-commitment-reminder:${dateKey}`,
      dedupeWindowHours: REMINDER_DEDUPE_WINDOW_HOURS,
    });
  }

  return targets.length;
}
