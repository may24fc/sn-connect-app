import { ensureOk } from '@/lib/api-error';
import { requestInvalidate } from '@/lib/mutation-helpers';
import { STALE_TIMES } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export interface AnnouncementComment {
  id: string;
  announcement_id: string;
  user_id: string;
  content: string;
  created_at: string;
  commenter_name: string | null;
  commenter_avatar_url?: string | null;
}

export interface AnnouncementCommentsResponse {
  data: Array<AnnouncementComment>;
  meta: { allowComments: boolean };
}

/** Cache keys touched (`meta.affects`) by every announcement mutation. */
const ANNOUNCEMENTS_AFFECTS = [queryKeys.announcements.all];

export function useAnnouncementComments(
  announcementId?: string | null,
  options: { enabled?: boolean } = {}
) {
  return useQuery({
    queryKey: queryKeys.announcements.comments(announcementId ?? 'unknown'),
    queryFn: async (): Promise<AnnouncementCommentsResponse> => {
      if (!announcementId) {
        return { data: [], meta: { allowComments: false } };
      }

      const response = await fetch(`/api/announcements/${announcementId}/comments`);
      await ensureOk(response, 'Failed to fetch announcement comments');
      return response.json();
    },
    enabled: (options.enabled ?? true) && Boolean(announcementId),
    staleTime: STALE_TIMES.dynamic,
  });
}

export function useCreateAnnouncementComment(announcementId?: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { affects: ANNOUNCEMENTS_AFFECTS },
    mutationFn: async (payload: { content: string }): Promise<{ data: AnnouncementComment }> => {
      if (!announcementId) {
        throw new Error('Announcement ID is required to add a comment');
      }

      const response = await fetch(`/api/announcements/${announcementId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      await ensureOk(response, 'Failed to post announcement comment');
      return response.json();
    },
    onMutate: async ({ content }) => {
      if (!announcementId) return undefined;
      const queryKey = queryKeys.announcements.comments(announcementId);
      await queryClient.cancelQueries({ queryKey });
      const optimisticId = `optimistic-comment-${crypto.randomUUID()}`;
      queryClient.setQueryData<AnnouncementCommentsResponse>(queryKey, (old) =>
        old
          ? {
              ...old,
              data: [
                ...old.data,
                {
                  id: optimisticId,
                  announcement_id: announcementId,
                  user_id: '',
                  content,
                  created_at: new Date().toISOString(),
                  commenter_name: 'You',
                },
              ],
            }
          : old
      );
      return { queryKey, optimisticId };
    },
    onSuccess: (response, _payload, context) => {
      if (context) {
        queryClient.setQueryData<AnnouncementCommentsResponse>(context.queryKey, (old) =>
          old
            ? {
                ...old,
                data: old.data.map((comment) =>
                  comment.id === context.optimisticId ? response.data : comment
                ),
              }
            : old
        );
      }
    },
    onError: (_error, _payload, context) => {
      // Remove only this create's temporary row; a snapshot restore would also
      // drop comments other pending mutations added meanwhile.
      if (!context) return;
      queryClient.setQueryData<AnnouncementCommentsResponse>(context.queryKey, (old) =>
        old
          ? { ...old, data: old.data.filter((comment) => comment.id !== context.optimisticId) }
          : old
      );
    },
    onSettled: () => {
      requestInvalidate(
        queryClient,
        announcementId ? [queryKeys.announcements.comments(announcementId)] : []
      );
    },
  });
}
