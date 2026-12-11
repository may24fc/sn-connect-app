import { auditIndexRun } from '@/lib/ai/rag/bsb-index-audit';
import { isComplete, runErasure, summarizeReport } from '@/lib/ai/rag/bsb-reconcile';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { inngest } from '../client';

/** Per run; the sweep and purge calls are bounded inside it. */
const ERASURE_BUDGET_MS = 50_000;

/**
 * Review round 1, B3: the erasure sweep and the deleted-thread purge, every 6 hours. The daily
 * reconcile cron runs them too, but a sweep can stop early (its 4 s start budget, lock skips,
 * the run cap), so a single daily run can't promise the 24-hour erasure window. Four runs a day
 * give at least three follow-ups inside it. Idempotent: with nothing to erase, each run is one
 * cheap query per job. An unfinished run throws a fixed error, so Inngest retries it and shows it
 * as failed. Inngest cron rather than Vercel cron: sub-daily Vercel crons need a paid plan, and
 * this repo already schedules with Inngest. Counts only in logs, the audit row and the result.
 */
export const bsbErasureSweep = inngest.createFunction(
  { id: 'bsb-erasure-sweep', retries: 2, concurrency: { limit: 1 } },
  { cron: 'TZ=UTC 15 */6 * * *' },
  async ({ step }) => {
    return step.run('erase', async () => {
      const admin = createSupabaseAdminClient();
      const report = await runErasure({
        admin,
        deadline: Date.now() + ERASURE_BUDGET_MS,
        log: (message, counts) => console.info(message, counts),
      });
      const summary = summarizeReport(report);
      const audited = await auditIndexRun(admin, 'bsb_index_erasure', summary);
      if (!(isComplete(report) && audited)) throw new Error('bsb erasure sweep incomplete');
      return { sweep: summary.sweep, purge: summary.purge };
    });
  }
);
