import { EventSchemas, Inngest } from 'inngest';

type Events = {
  'bsb/source.index.requested': {
    data: {
      /** bsb_okf_sources.id. The job reads everything else itself, so the event carries no content. */
      sourceId: string;
      /** Why it was queued, for counts only. */
      reason: 'intake' | 'approve' | 'reconcile';
    };
  };
  'bsb/document.discovered': {
    data: {
      fileId: string;
      folderPath: string[];
      modifiedTime: string;
    };
  };
  'drive/document.updated': {
    data: {
      /** Google Drive file ID extracted from the resource URI. */
      fileId: string;
      /** Google opaque resource identifier (x-goog-resource-id). */
      resourceId: string;
      /** Notification state: "update", "change", etc. */
      resourceState: string;
      /** Channel ID set when the watch was created. */
      channelId: string;
      /** ISO-8601 timestamp of when the webhook was received. */
      timestamp: string;
    };
  };
  'ats/resume.upload': {
    data: {
      /** UUID of the job_applications row. */
      applicationId: string;
      /** Supabase Storage path to the uploaded CV file. */
      filePath: string;
      /**
       * Enqueue generation (fencing token, lib/ats/evaluation-generation.ts). Absent only on events
       * from senders that predate it; their runs may write only rows with no generation.
       */
      generation?: string;
    };
  };
  /**
   * Never sent. Trigger of the legacy `ats-parse-resume` function, which is kept only so runs of it
   * that were scheduled or in flight at deploy can finish (see parse-resume-legacy.ts).
   */
  'ats/resume.upload.legacy': {
    data: {
      applicationId: string;
      filePath: string;
    };
  };
  'ats/resume.parsed': {
    data: {
      /** UUID of the job_applications row whose resume was parsed. */
      applicationId: string;
      /**
       * Enqueue generation (fencing token, lib/ats/evaluation-generation.ts). Absent only on events
       * from senders that predate it; their runs may write only rows with no generation.
       */
      generation?: string;
    };
  };
  'project-intake/received': {
    data: {
      /** Telegram chat ID the message originated from (string-encoded). */
      sourceChatId: string;
      /** Telegram message ID (string-encoded). */
      sourceMessageId: string;
      /** Auth user ID of the CEO whose Telegram chat the message came from. */
      senderUserId: string;
      /** Raw text body (already trimmed). Empty string when only voice. */
      text: string;
      /** Telegram file_id for the voice note, if any. */
      voiceFileId?: string;
      /** Mime type for the voice file, if any. */
      voiceMimeType?: string;
    };
  };
  'performance/five-percent.submitted': {
    data: {
      /** UUID of the newly inserted five_percent_reflections row. */
      submissionId: string;
      /** Reflection month (YYYY-MM). */
      monthKey: string;
    };
  };
  'expenses/receipt.uploaded': {
    data: {
      expenseEntryId: string;
      receiptDocumentId: string;
      filePath: string;
      mimeType: string;
      submittedBy: string;
    };
  };
  'telegram/ticket-delivery.requested': {
    data: { deliveryEventId: string };
  };
};

export const inngest = new Inngest({
  id: 'sn-hr-portal',
  schemas: new EventSchemas().fromRecord<Events>(),
});
