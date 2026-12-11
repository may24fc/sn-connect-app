'use client';

import {
  beginOptimistic,
  canRollback,
  settleOptimistic,
  useFamilyIdle,
} from '@/lib/mutation-helpers';
import type { NotificationType } from '@/lib/notifications/presentation';
import { type NotificationFilters, queryKeys } from '@/lib/query-keys';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

// --- Types ---

export interface NotificationRecord {
  id: string;
  user_id: string;
  type: NotificationType;
  title: string;
  message: string | null;
  link: string | null;
  is_read: boolean;
  read_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  expires_at: string | null;
}

export interface NotificationListResponse {
  data: Array<NotificationRecord>;
  unreadCount: number;
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

// --- Hooks ---

/** Mutation family shared by every optimistic notification mutation. */
const NOTIFICATIONS_FAMILY = queryKeys.notifications.all;

/** Fetch paginated notifications for the current user */
export function useNotifications(filters: NotificationFilters = {}) {
  return useQuery({
    queryKey: queryKeys.notifications.list(filters),
    queryFn: async (): Promise<NotificationListResponse> => {
      const params = new URLSearchParams();
      if (filters.page) params.append('page', String(filters.page));
      if (filters.pageSize) params.append('pageSize', String(filters.pageSize));
      if (filters.isRead !== undefined) params.append('isRead', String(filters.isRead));
      if (filters.type) params.append('type', filters.type);

      const response = await fetch(`/api/notifications?${params.toString()}`);
      if (!response.ok) throw new Error('Failed to fetch notifications');
      return response.json();
    },
  });
}

/** Poll unread notification count every 30s */
export function useUnreadCount() {
  const familyIdle = useFamilyIdle(NOTIFICATIONS_FAMILY);
  return useQuery({
    queryKey: queryKeys.notifications.unreadCount(),
    queryFn: async (): Promise<number> => {
      const params = new URLSearchParams({ isRead: 'false', pageSize: '1' });
      const response = await fetch(`/api/notifications?${params.toString()}`);
      if (!response.ok) throw new Error('Failed to fetch unread count');
      const data: NotificationListResponse = await response.json();
      return data.unreadCount;
    },
    // Poll every 30 seconds, paused while a notification mutation is pending
    refetchInterval: familyIdle ? 30_000 : false,
    staleTime: 15_000,
  });
}

/** Mark a single notification as read */
export function useMarkNotificationRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: NOTIFICATIONS_FAMILY,
    mutationFn: async (id: string): Promise<{ data: NotificationRecord }> => {
      const response = await fetch('/api/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) throw new Error('Failed to mark notification as read');
      return response.json();
    },
    onMutate: async (id) => {
      const token = beginOptimistic(queryClient, NOTIFICATIONS_FAMILY);
      await queryClient.cancelQueries({ queryKey: queryKeys.notifications.all });
      const previousLists = queryClient.getQueriesData<NotificationListResponse>({
        queryKey: queryKeys.notifications.lists(),
      });
      const previousUnreadCount = queryClient.getQueryData<number>(queryKeys.notifications.unreadCount());
      const readAt = new Date().toISOString();

      queryClient.setQueriesData<NotificationListResponse>(
        { queryKey: queryKeys.notifications.lists() },
        (old) => {
          if (!old) return old;
          const wasUnread = old.data.some((notification) => notification.id === id && !notification.is_read);
          return {
            ...old,
            data: old.data.map((notification) =>
              notification.id === id ? { ...notification, is_read: true, read_at: readAt } : notification
            ),
            unreadCount: wasUnread ? Math.max(0, old.unreadCount - 1) : old.unreadCount,
          };
        }
      );
      queryClient.setQueryData<number>(queryKeys.notifications.unreadCount(), (count) =>
        count === undefined ? count : Math.max(0, count - 1)
      );

      return { previousLists, previousUnreadCount, token };
    },
    onError: (_error, _id, context) => {
      if (!context || !canRollback(queryClient, NOTIFICATIONS_FAMILY, context.token)) return;
      for (const [key, data] of context.previousLists) queryClient.setQueryData(key, data);
      queryClient.setQueryData(queryKeys.notifications.unreadCount(), context.previousUnreadCount);
    },
    onSettled: () => {
      void settleOptimistic(queryClient, NOTIFICATIONS_FAMILY, [queryKeys.notifications.all]);
    },
  });
}

/** Mark all notifications as read */
export function useMarkAllRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: NOTIFICATIONS_FAMILY,
    mutationFn: async (): Promise<{ success: boolean }> => {
      const response = await fetch('/api/notifications', {
        method: 'POST',
      });
      if (!response.ok) throw new Error('Failed to mark all as read');
      return response.json();
    },
    onMutate: async () => {
      const token = beginOptimistic(queryClient, NOTIFICATIONS_FAMILY);
      await queryClient.cancelQueries({ queryKey: queryKeys.notifications.all });
      const previousLists = queryClient.getQueriesData<NotificationListResponse>({
        queryKey: queryKeys.notifications.lists(),
      });
      const previousUnreadCount = queryClient.getQueryData<number>(queryKeys.notifications.unreadCount());
      const readAt = new Date().toISOString();

      queryClient.setQueriesData<NotificationListResponse>(
        { queryKey: queryKeys.notifications.lists() },
        (old) =>
          old
            ? {
                ...old,
                data: old.data.map((notification) => ({ ...notification, is_read: true, read_at: readAt })),
                unreadCount: 0,
              }
            : old
      );
      queryClient.setQueryData(queryKeys.notifications.unreadCount(), 0);

      return { previousLists, previousUnreadCount, token };
    },
    onError: (_error, _variables, context) => {
      if (!context || !canRollback(queryClient, NOTIFICATIONS_FAMILY, context.token)) return;
      for (const [key, data] of context.previousLists) queryClient.setQueryData(key, data);
      queryClient.setQueryData(queryKeys.notifications.unreadCount(), context.previousUnreadCount);
    },
    onSettled: () => {
      void settleOptimistic(queryClient, NOTIFICATIONS_FAMILY, [queryKeys.notifications.all]);
    },
  });
}

/** Delete a notification */
export function useDeleteNotification() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: NOTIFICATIONS_FAMILY,
    mutationFn: async (id: string): Promise<{ success: boolean }> => {
      const response = await fetch(`/api/notifications?id=${id}`, {
        method: 'DELETE',
      });
      if (!response.ok) throw new Error('Failed to delete notification');
      return response.json();
    },
    onMutate: async (id) => {
      const token = beginOptimistic(queryClient, NOTIFICATIONS_FAMILY);
      await queryClient.cancelQueries({ queryKey: queryKeys.notifications.all });
      const previousLists = queryClient.getQueriesData<NotificationListResponse>({
        queryKey: queryKeys.notifications.lists(),
      });
      const previousUnreadCount = queryClient.getQueryData<number>(queryKeys.notifications.unreadCount());
      let removedUnread = false;

      queryClient.setQueriesData<NotificationListResponse>(
        { queryKey: queryKeys.notifications.lists() },
        (old) => {
          if (!old) return old;
          const removed = old.data.find((notification) => notification.id === id);
          removedUnread ||= Boolean(removed && !removed.is_read);
          return {
            ...old,
            data: old.data.filter((notification) => notification.id !== id),
            unreadCount: removed && !removed.is_read ? Math.max(0, old.unreadCount - 1) : old.unreadCount,
            pagination: {
              ...old.pagination,
              total: Math.max(0, old.pagination.total - (removed ? 1 : 0)),
            },
          };
        }
      );
      if (removedUnread) {
        queryClient.setQueryData<number>(queryKeys.notifications.unreadCount(), (count) =>
          count === undefined ? count : Math.max(0, count - 1)
        );
      }

      return { previousLists, previousUnreadCount, token };
    },
    onError: (_error, _id, context) => {
      if (!context || !canRollback(queryClient, NOTIFICATIONS_FAMILY, context.token)) return;
      for (const [key, data] of context.previousLists) queryClient.setQueryData(key, data);
      queryClient.setQueryData(queryKeys.notifications.unreadCount(), context.previousUnreadCount);
    },
    onSettled: () => {
      void settleOptimistic(queryClient, NOTIFICATIONS_FAMILY, [queryKeys.notifications.all]);
    },
  });
}
