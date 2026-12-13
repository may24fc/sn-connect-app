import { serve } from 'inngest/next';
import { inngest } from '@/lib/inngest/client';
import { processDriveDoc } from '@/lib/inngest/functions/process-drive-doc';
import { processBsbIntake } from '@/lib/inngest/functions/process-bsb-intake';
import { indexBsbSourceFunction } from '@/lib/inngest/functions/index-bsb-source';
import { bsbErasureSweep } from '@/lib/inngest/functions/bsb-erasure-sweep';
import { parseResume } from '@/lib/inngest/functions/parse-resume';
import { parseResumeLegacyDrain } from '@/lib/inngest/functions/parse-resume-drain';
import { evaluateResume } from '@/lib/inngest/functions/evaluate-resume';
import { processProjectIntake } from '@/lib/inngest/functions/process-project-intake';
import { processExpenseReceipt } from '@/lib/inngest/functions/process-expense-receipt';
import { deliverFivePercentSummary } from '@/lib/inngest/functions/deliver-five-percent-summary';
import { remindFivePercentCommitments } from '@/lib/inngest/functions/remind-five-percent-commitments';
import { deliverTelegramTicket, sweepTelegramTicketDeliveries } from '@/lib/inngest/functions/deliver-telegram-ticket';

export const runtime = 'nodejs';

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    processDriveDoc,
    processBsbIntake,
    indexBsbSourceFunction,
    bsbErasureSweep,
    parseResume,
    parseResumeLegacyDrain,
    evaluateResume,
    processProjectIntake,
    processExpenseReceipt,
    deliverFivePercentSummary,
    remindFivePercentCommitments,
    deliverTelegramTicket,
    sweepTelegramTicketDeliveries,
  ],
});
