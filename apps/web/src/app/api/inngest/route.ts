import { inngest } from '@/lib/inngest/client';
import { bsbErasureSweep } from '@/lib/inngest/functions/bsb-erasure-sweep';
import { deliverFivePercentSummary } from '@/lib/inngest/functions/deliver-five-percent-summary';
import { evaluateResume } from '@/lib/inngest/functions/evaluate-resume';
import { indexBsbSourceFunction } from '@/lib/inngest/functions/index-bsb-source';
import { parseResume } from '@/lib/inngest/functions/parse-resume';
import { parseResumeLegacy } from '@/lib/inngest/functions/parse-resume-legacy';
import { processBsbIntake } from '@/lib/inngest/functions/process-bsb-intake';
import { processDriveDoc, processDriveDocForced } from '@/lib/inngest/functions/process-drive-doc';
import { processExpenseReceipt } from '@/lib/inngest/functions/process-expense-receipt';
import { processProjectIntake } from '@/lib/inngest/functions/process-project-intake';
import { remindFivePercentCommitments } from '@/lib/inngest/functions/remind-five-percent-commitments';
import { serve } from 'inngest/next';

export const runtime = 'nodejs';

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    processDriveDoc,
    processDriveDocForced,
    processBsbIntake,
    indexBsbSourceFunction,
    bsbErasureSweep,
    parseResume,
    parseResumeLegacy,
    evaluateResume,
    processProjectIntake,
    processExpenseReceipt,
    deliverFivePercentSummary,
    remindFivePercentCommitments,
  ],
});
