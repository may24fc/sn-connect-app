import { clearIntakeFailure, recordIntakeFailure, syncIntakeDoc } from '@/lib/bsb/intake';
import { inngest } from '../client';

export const processBsbIntake = inngest.createFunction(
  { id: 'process-bsb-intake', retries: 3, throttle: { limit: 20, period: '1m' } },
  { event: 'bsb/document.discovered' },
  async ({ event }) => {
    try {
      const result = await syncIntakeDoc(event.data.fileId, event.data.folderPath);
      await clearIntakeFailure(event.data.fileId);
      return result;
    } catch (error) {
      await recordIntakeFailure(event.data.fileId, event.data.folderPath[0] ?? '', error);
      throw error;
    }
  },
);
