import { requestInvalidate } from '@/lib/mutation-helpers';
import { stageFormDataFiles } from '@/lib/storage/stage-form-data';
import { queryKeys } from '@/lib/query-keys';
import { useMutation, useQueryClient } from '@tanstack/react-query';

export function useUploadAnnouncementAttachment(announcementId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append('file', file);

      const response = await fetch(`/api/announcements/${announcementId}/attachments`, {
        method: 'POST',
        body: await stageFormDataFiles(formData),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to upload attachment');
      }

      return response.json();
    },
    onSuccess: () => {
      requestInvalidate(queryClient, [queryKeys.announcements.attachments(announcementId)]);
      requestInvalidate(queryClient, [queryKeys.announcements.detail(announcementId)]);
    },
  });
}
