import {
  loadCommitmentReminderTargets,
  sendCommitmentReminders,
} from '@/lib/performance/five-percent-commitment-reminders';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { inngest } from '../client';

/**
 * Twice a week (Monday and Thursday, 09:00 Manila) reminds everyone whose latest
 * 5% Reflection still has an open commitment to revisit their goals and tick off
 * what they have done. Notification dedupe keeps retries from double-sending.
 */
export const remindFivePercentCommitments = inngest.createFunction(
  {
    id: 'performance-five-percent-commitment-reminders',
    retries: 2,
    concurrency: { limit: 1 },
  },
  { cron: 'TZ=Asia/Manila 0 9 * * 1,4' },
  async ({ step }) => {
    const targets = await step.run('find-open-commitments', () =>
      loadCommitmentReminderTargets(createSupabaseAdminClient(), new Date())
    );

    if (targets.length === 0) {
      return { status: 'skipped', reason: 'no_open_commitments' };
    }

    const reminded = await step.run('send-reminders', () =>
      sendCommitmentReminders(targets, new Date())
    );

    return { status: 'sent', reminded };
  }
);
