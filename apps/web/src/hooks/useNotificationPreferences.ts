'use client';

import {
  beginOptimistic,
  canRollback,
  settleOptimistic,
  useFamilyIdle,
} from '@/lib/mutation-helpers';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  extractNotificationPreferencesUpdate,
  normalizeNotificationPreferences,
} from '@/lib/settings/notification-preferences';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

interface CreateTelegramLinkResponse {
  connectUrl: string;
  expiresAt: string;
  preferences: NotificationPreferences;
}

export const notificationPreferenceKeys = {
  all: ['notification-preferences'] as const,
  user: (userId: string) => [...notificationPreferenceKeys.all, userId] as const,
};

/** Mutation family shared by every notification-preference mutation. */
const NOTIFICATION_PREFERENCES_FAMILY = notificationPreferenceKeys.all;

export function useNotificationPreferences(userId: string | undefined) {
  const familyIdle = useFamilyIdle(NOTIFICATION_PREFERENCES_FAMILY);
  return useQuery({
    queryKey: notificationPreferenceKeys.user(userId ?? ''),
    queryFn: async (): Promise<NotificationPreferences> => {
      const response = await fetch(`/api/users/${userId}/notification-preferences`);

      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(
          error?.details || error?.error || 'Failed to load notification preferences'
        );
      }

      const json = await response.json();
      return normalizeNotificationPreferences(json.data);
    },
    enabled: Boolean(userId),
    staleTime: 60_000,
    placeholderData: DEFAULT_NOTIFICATION_PREFERENCES,
    // Poll while a Telegram link is pending, paused while a preference mutation is pending
    refetchInterval: (query) =>
      familyIdle && query.state.data?.telegramLinkState === 'pending' ? 5_000 : false,
  });
}

export function useUpdateNotificationPreferences(userId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: NOTIFICATION_PREFERENCES_FAMILY,
    mutationFn: async (payload: NotificationPreferences): Promise<NotificationPreferences> => {
      const response = await fetch(`/api/users/${userId}/notification-preferences`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(extractNotificationPreferencesUpdate(payload)),
      });

      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(
          error?.details || error?.error || 'Failed to update notification preferences'
        );
      }

      const json = await response.json();
      return normalizeNotificationPreferences(json.data);
    },
    onMutate: async (payload) => {
      if (!userId) return undefined;

      const token = beginOptimistic(queryClient, NOTIFICATION_PREFERENCES_FAMILY);
      const queryKey = notificationPreferenceKeys.user(userId);
      await queryClient.cancelQueries({ queryKey });
      const previousPreferences = queryClient.getQueryData<NotificationPreferences>(queryKey);
      queryClient.setQueryData(queryKey, payload);

      return { queryKey, previousPreferences, token };
    },
    onError: (_error, _payload, context) => {
      if (context && canRollback(queryClient, NOTIFICATION_PREFERENCES_FAMILY, context.token)) {
        queryClient.setQueryData(context.queryKey, context.previousPreferences);
      }
    },
    onSuccess: (data) => {
      // A later pending save already shows its own optimistic state; writing this
      // older response would briefly revert it. The idle reconcile covers it.
      if (!userId || queryClient.isMutating({ mutationKey: NOTIFICATION_PREFERENCES_FAMILY }) > 1) {
        return;
      }

      queryClient.setQueryData(notificationPreferenceKeys.user(userId), data);
    },
    onSettled: () => {
      void settleOptimistic(
        queryClient,
        NOTIFICATION_PREFERENCES_FAMILY,
        userId ? [notificationPreferenceKeys.user(userId)] : []
      );
    },
  });
}

export function useCreateTelegramLink(userId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (): Promise<CreateTelegramLinkResponse> => {
      const response = await fetch(`/api/users/${userId}/notification-preferences/telegram-link`, {
        method: 'POST',
      });

      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(
          error?.details || error?.error || 'Failed to create Telegram connection link'
        );
      }

      const json = await response.json();
      return {
        connectUrl: json.data.connectUrl,
        expiresAt: json.data.expiresAt,
        preferences: normalizeNotificationPreferences(json.data.preferences),
      };
    },
    onSuccess: (data) => {
      if (!userId) {
        return;
      }

      queryClient.setQueryData(notificationPreferenceKeys.user(userId), data.preferences);
    },
  });
}

export function useDisconnectTelegram(userId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: NOTIFICATION_PREFERENCES_FAMILY,
    mutationFn: async (): Promise<NotificationPreferences> => {
      const response = await fetch(`/api/users/${userId}/notification-preferences/telegram-link`, {
        method: 'DELETE',
      });

      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.details || error?.error || 'Failed to disconnect Telegram');
      }

      const json = await response.json();
      return normalizeNotificationPreferences(json.data);
    },
    onSuccess: (data) => {
      if (userId) {
        queryClient.setQueryData(notificationPreferenceKeys.user(userId), data);
      }
    },
    onSettled: () => {
      void settleOptimistic(
        queryClient,
        NOTIFICATION_PREFERENCES_FAMILY,
        userId ? [notificationPreferenceKeys.user(userId)] : []
      );
    },
  });
}
