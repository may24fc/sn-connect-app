import { beginOptimistic, canRollback, settleOptimistic } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { AnnouncementRecord } from './useAnnouncements';

/** Mutation family shared by every announcement mutation. */
const ANNOUNCEMENTS_FAMILY = queryKeys.announcements.all;

export function usePublishAnnouncement() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: ANNOUNCEMENTS_FAMILY,
    mutationFn: async (id: string): Promise<{ data: AnnouncementRecord }> => {
      const response = await fetch(`/api/announcements/${id}/publish`, {
        method: 'POST',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to publish announcement');
      }

      return response.json();
    },
    onSettled: () => {
      void settleOptimistic(queryClient, ANNOUNCEMENTS_FAMILY, [queryKeys.announcements.all]);
    },
  });
}

export function useArchiveAnnouncement() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: ANNOUNCEMENTS_FAMILY,
    mutationFn: async (id: string): Promise<{ data: AnnouncementRecord }> => {
      const response = await fetch(`/api/announcements/${id}/archive`, {
        method: 'POST',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to archive announcement');
      }

      return response.json();
    },
    onSettled: () => {
      void settleOptimistic(queryClient, ANNOUNCEMENTS_FAMILY, [queryKeys.announcements.all]);
    },
  });
}

export function useRestoreAnnouncement() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: ANNOUNCEMENTS_FAMILY,
    mutationFn: async (id: string): Promise<{ data: AnnouncementRecord }> => {
      const response = await fetch(`/api/announcements/${id}/restore`, {
        method: 'POST',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to restore announcement');
      }

      return response.json();
    },
    onSettled: () => {
      void settleOptimistic(queryClient, ANNOUNCEMENTS_FAMILY, [queryKeys.announcements.all]);
    },
  });
}

export function useToggleAnnouncementPin() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: ANNOUNCEMENTS_FAMILY,
    mutationFn: async ({ id, pinned }: { id: string; pinned: boolean }) => {
      const response = await fetch(`/api/announcements/${id}/pin`, {
        method: pinned ? 'POST' : 'DELETE',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to update pinned state');
      }

      return response.json();
    },
    onMutate: async ({ id, pinned }) => {
      const token = beginOptimistic(queryClient, ANNOUNCEMENTS_FAMILY);
      await queryClient.cancelQueries({ queryKey: queryKeys.announcements.all });
      const previousAnnouncements = queryClient.getQueriesData<unknown>({
        queryKey: queryKeys.announcements.all,
      });

      queryClient.setQueriesData<{ data: AnnouncementRecord | Array<AnnouncementRecord> }>(
        { queryKey: queryKeys.announcements.all },
        (old) => {
          if (!old) return old;
          if (Array.isArray(old.data)) {
            return {
              ...old,
              data: old.data.map((announcement) =>
                announcement.id === id ? { ...announcement, is_pinned: pinned } : announcement
              ),
            };
          }
          return old.data.id === id
            ? { ...old, data: { ...old.data, is_pinned: pinned } }
            : old;
        }
      );

      return { previousAnnouncements, token };
    },
    onError: (_error, _variables, context) => {
      if (!context || !canRollback(queryClient, ANNOUNCEMENTS_FAMILY, context.token)) return;
      for (const [key, data] of context.previousAnnouncements) {
        queryClient.setQueryData(key, data);
      }
    },
    onSettled: (_data, _error, variables) => {
      void settleOptimistic(queryClient, ANNOUNCEMENTS_FAMILY, [
        queryKeys.announcements.all,
        queryKeys.announcements.detail(variables.id),
      ]);
    },
  });
}
