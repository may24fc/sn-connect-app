import { clearIntakeFailure, recordIntakeFailure, syncIntakeDoc } from '@/lib/bsb/intake';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { inngest } from '../client';

export const processBsbIntake = inngest.createFunction(
  { id: 'process-bsb-intake', retries: 3, throttle: { limit: 20, period: '1m' } },
  { event: 'bsb/document.discovered' },
  async ({ event, step }) => {
    const synced = await step.run('sync', async () => {
      try {
        const result = await syncIntakeDoc(event.data.fileId, event.data.folderPath);
        await clearIntakeFailure(event.data.fileId);
        if (result !== 'created' && result !== 'refreshed') return { result, sourceId: null };
        // The imported or refreshed note needs (re)indexing: look up its id for the event.
        const { data } = await createSupabaseAdminClient()
          .from('bsb_okf_sources')
          .select('id')
          .eq('drive_file_id', event.data.fileId)
          .maybeSingle();
        return { result, sourceId: typeof data?.id === 'string' ? data.id : null };
      } catch (error) {
        await recordIntakeFailure(event.data.fileId, event.data.folderPath[0] ?? '', error);
        throw error;
      }
    });
    // D3: a separate step, so a failed send is retried without re-running the sync. A note that
    // never gets the event is picked up by the daily reconcile.
    if (synced.sourceId) {
      await step.sendEvent('request-index', {
        name: 'bsb/source.index.requested',
        data: { sourceId: synced.sourceId, reason: 'intake' },
      });
    }
    return synced.result;
  }
);
