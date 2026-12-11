import type { buildChristmasTreeSnapshot } from '@/app/api/christmas-tree/_lib';
import { installOrRefetch, requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { STALE_TIMES } from '@/lib/query-client';
import { queryKeys } from '@/lib/query-keys';
import type {
  ChristmasDecorationEnableInput,
  ChristmasDecorationRemoveInput,
  ChristmasExchangeGiftAddressInput,
  ChristmasOrnamentMoveInput,
  ChristmasOrnamentPlacementInput,
  ChristmasStrandGeometry,
  ChristmasStrandSaveInput,
  ChristmasWishDeleteInput,
  ChristmasWishUpsertInput,
} from '@/lib/schemas/christmas-tree.schema';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import type { REALTIME_SUBSCRIBE_STATES } from '@supabase/supabase-js';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

export type ChristmasTreeSnapshot = Awaited<ReturnType<typeof buildChristmasTreeSnapshot>>;

const RECENT_LOCAL_MUTATION_WINDOW_MS = 2_000;
const localSnapshotUpdatedAt = new WeakMap<QueryClient, number>();

/** Every Christmas Tree mutation patches, installs or invalidates this one snapshot. */
const TREE_KEY = queryKeys.christmasTree.current();
const TREE_AFFECTS = [TREE_KEY];

/**
 * Installs a mutation's server snapshot. While another tree mutation is pending the
 * snapshot predates it, so the coordinator refetches the tree once idle instead.
 */
function installTreeSnapshot(queryClient: QueryClient, data: ChristmasTreeSnapshot) {
  if (installOrRefetch(queryClient, TREE_KEY, data)) {
    localSnapshotUpdatedAt.set(queryClient, Date.now());
  }
}

/** Restores a whole-snapshot rollback, or refetches when another change overlaps it. */
function rollbackTreeSnapshot(
  queryClient: QueryClient,
  previous: ChristmasTreeSnapshot | undefined
) {
  rollbackOrRefetch(queryClient, TREE_AFFECTS, () => {
    queryClient.setQueryData(TREE_KEY, previous);
    localSnapshotUpdatedAt.set(queryClient, Date.now());
  });
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = (await response.json().catch(() => ({}))) as { data?: T; error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body.data as T;
}

export function useChristmasTree() {
  return useQuery({
    queryKey: queryKeys.christmasTree.current(),
    queryFn: () => fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/current'),
    staleTime: STALE_TIMES.dynamic,
  });
}

export function useDrawChristmasExchangeGiftPartner() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: () =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/exchange-gift', {
        method: 'POST',
      }),
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useSaveChristmasExchangeGiftAddress() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (payload: ChristmasExchangeGiftAddressInput) =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/exchange-gift/address', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function usePlaceChristmasOrnament() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (payload: ChristmasOrnamentPlacementInput) =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/ornament', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onMutate: async (payload) => {
      const queryKey = queryKeys.christmasTree.current();
      await queryClient.cancelQueries({ queryKey });
      const id = `optimistic-ornament-${crypto.randomUUID()}`;
      let placed = false;
      queryClient.setQueryData<ChristmasTreeSnapshot>(queryKey, (old) => {
        if (!old || old.myOrnament) return old;
        placed = true;
        return {
          ...old,
          myOrnament: {
            id,
            user_id: 'optimistic-current-user',
            asset_type: payload.assetType,
            position_x: payload.positionX,
            position_y: payload.positionY,
          },
          ornaments: [
            ...old.ornaments,
            {
              id,
              ownerName: 'You',
              assetType: payload.assetType,
              positionX: payload.positionX,
              positionY: payload.positionY,
              wishes: [],
            },
          ],
        };
      });
      return { optimisticId: placed ? id : null };
    },
    onError: (_error, _variables, context) => {
      // A failed placement removes only its own optimistic ornament.
      const optimisticId = context?.optimisticId;
      if (!optimisticId) return;
      queryClient.setQueryData<ChristmasTreeSnapshot>(TREE_KEY, (old) =>
        old
          ? {
              ...old,
              myOrnament: old.myOrnament?.id === optimisticId ? null : old.myOrnament,
              ornaments: old.ornaments.filter((ornament) => ornament.id !== optimisticId),
            }
          : old
      );
    },
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useDeleteChristmasOrnament() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: () =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/ornament', { method: 'DELETE' }),
    onMutate: async () => {
      const queryKey = queryKeys.christmasTree.current();
      await queryClient.cancelQueries({ queryKey });
      const previousSnapshot = queryClient.getQueryData<ChristmasTreeSnapshot>(queryKey);
      queryClient.setQueryData<ChristmasTreeSnapshot>(queryKey, (old) =>
        old?.myOrnament
          ? {
              ...old,
              myOrnament: null,
              ornaments: old.ornaments.filter((ornament) => ornament.id !== old.myOrnament?.id),
            }
          : old
      );
      return { previousSnapshot };
    },
    onError: (_error, _variables, context) => {
      if (context) rollbackTreeSnapshot(queryClient, context.previousSnapshot);
    },
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useAdminDeleteChristmasOrnament() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (ornamentId: string) =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/ornament', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ornamentId }),
      }),
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useEnableChristmasDecoration() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (payload: ChristmasDecorationEnableInput) =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/decorations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useRemoveChristmasDecoration() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (payload: ChristmasDecorationRemoveInput) =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/decorations', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onMutate: async (payload) => {
      if (!('strandId' in payload)) return { previousSnapshot: null, removedLight: false };
      const queryKey = queryKeys.christmasTree.current();
      await queryClient.cancelQueries({ queryKey });
      const previousSnapshot = queryClient.getQueryData<ChristmasTreeSnapshot>(queryKey);
      const removedLight =
        previousSnapshot?.strands.some(
          (strand) => strand.id === payload.strandId && strand.kind === 'lights'
        ) ?? false;
      if (removedLight) {
        queryClient.setQueryData<ChristmasTreeSnapshot>(queryKey, (old) =>
          old
            ? { ...old, strands: old.strands.filter((strand) => strand.id !== payload.strandId) }
            : old
        );
        localSnapshotUpdatedAt.set(queryClient, Date.now());
      }
      return { previousSnapshot, removedLight };
    },
    onError: (_error, _payload, context) => {
      if (!context?.removedLight) return;
      if (!context.previousSnapshot) {
        requestInvalidate(queryClient, TREE_AFFECTS);
        return;
      }
      rollbackTreeSnapshot(queryClient, context.previousSnapshot);
    },
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useSaveChristmasStrand() {
  const queryClient = useQueryClient();
  const versions = useRef(new Map<string, number>());
  const confirmed = useRef(new Map<string, ChristmasStrandGeometry>());
  const pending = useRef(new Map<string, Promise<ChristmasTreeSnapshot>>());
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (payload: ChristmasStrandSaveInput) => {
      const send = () =>
        fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/decorations', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      if (!payload.strandId) return send();
      const strandId = payload.strandId;
      const previous = pending.current.get(strandId);
      const request = previous ? previous.catch(() => undefined).then(send) : send();
      pending.current.set(strandId, request);
      const clearPending = () => {
        if (pending.current.get(strandId) === request) pending.current.delete(strandId);
      };
      void request.then(clearPending, clearPending);
      return request;
    },
    onMutate: async (payload) => {
      // Strand moves keep their own per-strand version ordering and targeted rollback;
      // `meta.affects` joins them to the tree's coordinated refetches.
      const strandId = payload.strandId;
      if (!strandId) {
        if (payload.decoration !== 'lights')
          return { strandId: null, version: 0, optimisticId: null, previousSnapshot: null };
        const queryKey = queryKeys.christmasTree.current();
        await queryClient.cancelQueries({ queryKey });
        const previousSnapshot = queryClient.getQueryData<ChristmasTreeSnapshot>(queryKey);
        const optimisticId = `optimistic-light-${crypto.randomUUID()}`;
        queryClient.setQueryData<ChristmasTreeSnapshot>(queryKey, (old) =>
          old
            ? {
                ...old,
                decoration: old.decoration
                  ? { ...old.decoration, lights_unlocked: true }
                  : old.decoration,
                manualDecorations: { ...old.manualDecorations, lights: true },
                strands: [
                  ...old.strands,
                  { id: optimisticId, kind: 'lights', geometry: payload.geometry },
                ],
              }
            : old
        );
        localSnapshotUpdatedAt.set(queryClient, Date.now());
        return { strandId: null, version: 0, optimisticId, previousSnapshot };
      }
      const version = (versions.current.get(strandId) ?? 0) + 1;
      versions.current.set(strandId, version);
      const queryKey = queryKeys.christmasTree.current();
      await queryClient.cancelQueries({ queryKey });
      const old = queryClient.getQueryData<ChristmasTreeSnapshot>(queryKey);
      const previousGeometry = old?.strands.find((strand) => strand.id === strandId)?.geometry;
      if (previousGeometry && !confirmed.current.has(strandId)) {
        confirmed.current.set(strandId, previousGeometry);
      }
      if (versions.current.get(strandId) === version) {
        queryClient.setQueryData<ChristmasTreeSnapshot>(queryKey, (snapshot) =>
          snapshot
            ? {
                ...snapshot,
                strands: snapshot.strands.map((strand) =>
                  strand.id === strandId ? { ...strand, geometry: payload.geometry } : strand
                ),
              }
            : snapshot
        );
        localSnapshotUpdatedAt.set(queryClient, Date.now());
      }
      return { strandId, version, optimisticId: null, previousSnapshot: null };
    },
    onError: (_error, _payload, context) => {
      if (context?.optimisticId) {
        // A failed light creation always removes its own optimistic strand (an exact
        // inverse). The unlocked-lights flags come from a snapshot that may predate
        // another pending tree mutation, so they are restored only when none overlaps;
        // otherwise the tree is refetched once idle.
        const { optimisticId, previousSnapshot } = context;
        queryClient.setQueryData<ChristmasTreeSnapshot>(TREE_KEY, (old) =>
          old
            ? { ...old, strands: old.strands.filter((strand) => strand.id !== optimisticId) }
            : old
        );
        rollbackOrRefetch(queryClient, TREE_AFFECTS, () => {
          if (!previousSnapshot) return;
          queryClient.setQueryData<ChristmasTreeSnapshot>(TREE_KEY, (old) =>
            old
              ? {
                  ...old,
                  manualDecorations: previousSnapshot.manualDecorations,
                  decoration: previousSnapshot.decoration,
                }
              : old
          );
        });
        localSnapshotUpdatedAt.set(queryClient, Date.now());
        return;
      }
      // A skipped targeted rollback (superseded move or unknown geometry) refetches the
      // tree once no other tree mutation is pending.
      if (!context?.strandId || versions.current.get(context.strandId) !== context.version) {
        requestInvalidate(queryClient, TREE_AFFECTS);
        return;
      }
      const previousGeometry = confirmed.current.get(context.strandId);
      if (!previousGeometry) {
        requestInvalidate(queryClient, TREE_AFFECTS);
        return;
      }
      queryClient.setQueryData<ChristmasTreeSnapshot>(queryKeys.christmasTree.current(), (old) =>
        old
          ? {
              ...old,
              strands: old.strands.map((strand) =>
                strand.id === context.strandId ? { ...strand, geometry: previousGeometry } : strand
              ),
            }
          : old
      );
    },
    onSuccess: (data, payload, context) => {
      if (!payload.strandId) {
        const current = queryClient.getQueryData<ChristmasTreeSnapshot>(
          queryKeys.christmasTree.current()
        );
        installTreeSnapshot(queryClient, {
          ...data,
          strands: data.strands.map((strand) => {
            const moving = pending.current.has(strand.id);
            const optimistic = current?.strands.find((item) => item.id === strand.id);
            return moving && optimistic ? { ...strand, geometry: optimistic.geometry } : strand;
          }),
        });
        return;
      }
      const saved = data.strands.find((strand) => strand.id === payload.strandId);
      if (saved) confirmed.current.set(payload.strandId, saved.geometry);
      if (versions.current.get(payload.strandId) !== context.version) return;
      if (!saved || !queryClient.getQueryData<ChristmasTreeSnapshot>(TREE_KEY)) {
        installTreeSnapshot(queryClient, data);
        return;
      }
      queryClient.setQueryData<ChristmasTreeSnapshot>(TREE_KEY, (old) =>
        old
          ? {
              ...old,
              strands: old.strands.map((strand) =>
                strand.id === saved.id ? { ...strand, geometry: saved.geometry } : strand
              ),
            }
          : old
      );
      localSnapshotUpdatedAt.set(queryClient, Date.now());
    },
    // A later queued move is still pending, so the coordinator defers this refetch until
    // the last overlapping tree mutation settles, which keeps the per-strand ordering.
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useMoveChristmasOrnament() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (payload: ChristmasOrnamentMoveInput) =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/ornament', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onMutate: async (payload) => {
      const queryKey = queryKeys.christmasTree.current();
      await queryClient.cancelQueries({ queryKey });
      const previousSnapshot = queryClient.getQueryData<ChristmasTreeSnapshot>(queryKey);
      queryClient.setQueryData<ChristmasTreeSnapshot>(queryKey, (old) =>
        old?.myOrnament
          ? {
              ...old,
              ornaments: old.ornaments.map((ornament) =>
                ornament.id === old.myOrnament?.id
                  ? { ...ornament, positionX: payload.positionX, positionY: payload.positionY }
                  : ornament
              ),
            }
          : old
      );
      return { previousSnapshot };
    },
    onError: (_error, _variables, context) => {
      if (context) rollbackTreeSnapshot(queryClient, context.previousSnapshot);
    },
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useUpsertChristmasWish() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (payload: ChristmasWishUpsertInput) =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/wishes', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onMutate: async (payload) => {
      const queryKey = queryKeys.christmasTree.current();
      await queryClient.cancelQueries({ queryKey });
      const previousSnapshot = queryClient.getQueryData<ChristmasTreeSnapshot>(queryKey);
      queryClient.setQueryData<ChristmasTreeSnapshot>(queryKey, (old) => {
        if (!old?.myOrnament) return old;
        return {
          ...old,
          ornaments: old.ornaments.map((ornament) =>
            ornament.id !== old.myOrnament?.id
              ? ornament
              : {
                  ...ornament,
                  wishes: [
                    ...ornament.wishes.filter(
                      (wish) =>
                        wish.category !== payload.category ||
                        wish.item_number !== payload.itemNumber
                    ),
                    {
                      ornament_id: old.myOrnament.id,
                      category: payload.category,
                      item_number: payload.itemNumber,
                      content: payload.content,
                      link_url: payload.linkUrl,
                      submitted_at: new Date().toISOString(),
                    },
                  ],
                }
          ),
        };
      });
      return { previousSnapshot };
    },
    onError: (_error, _variables, context) => {
      if (context) rollbackTreeSnapshot(queryClient, context.previousSnapshot);
    },
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useDeleteChristmasWish() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: TREE_AFFECTS },
    mutationFn: (payload: ChristmasWishDeleteInput) =>
      fetchJson<ChristmasTreeSnapshot>('/api/christmas-tree/wishes', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onMutate: async (payload) => {
      const queryKey = queryKeys.christmasTree.current();
      await queryClient.cancelQueries({ queryKey });
      const previousSnapshot = queryClient.getQueryData<ChristmasTreeSnapshot>(queryKey);
      queryClient.setQueryData<ChristmasTreeSnapshot>(queryKey, (old) =>
        old?.myOrnament
          ? {
              ...old,
              ornaments: old.ornaments.map((ornament) =>
                ornament.id === old.myOrnament?.id
                  ? {
                      ...ornament,
                      wishes: ornament.wishes.filter(
                        (wish) =>
                          wish.category !== payload.category ||
                          wish.item_number !== payload.itemNumber
                      ),
                    }
                  : ornament
              ),
            }
          : old
      );
      return { previousSnapshot };
    },
    onError: (_error, _variables, context) => {
      if (context) rollbackTreeSnapshot(queryClient, context.previousSnapshot);
    },
    onSuccess: (data) => installTreeSnapshot(queryClient, data),
    onSettled: () => requestInvalidate(queryClient, TREE_AFFECTS),
  });
}

export function useChristmasTreeRealtime(
  enabled = true
): 'connected' | 'connecting' | 'fallback' | 'unavailable' {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<'connected' | 'connecting' | 'fallback' | 'unavailable'>(
    'connecting'
  );
  const invalidationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const refreshWhenVisibleRef = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const supabase = createSupabaseBrowserClient();
    if (!supabase) {
      setStatus('unavailable');
      return;
    }

    const refresh = (ignoreRecentLocalMutation = false) => {
      if (document.visibilityState === 'hidden') {
        refreshWhenVisibleRef.current = true;
        return;
      }
      const recentlyUpdatedLocally =
        Date.now() - (localSnapshotUpdatedAt.get(queryClient) ?? 0) <
        RECENT_LOCAL_MUTATION_WINDOW_MS;
      if (!ignoreRecentLocalMutation && recentlyUpdatedLocally) return;

      refreshWhenVisibleRef.current = false;
      // Deferred while a tree mutation is pending: the refetch would predate that change.
      // A burst of realtime events must not keep cancelling the refetch in flight.
      requestInvalidate(queryClient, TREE_AFFECTS, { cancelRefetch: false });
    };
    const invalidate = () => {
      if (invalidationTimerRef.current) clearTimeout(invalidationTimerRef.current);
      invalidationTimerRef.current = setTimeout(() => {
        refresh();
      }, 300);
    };
    const startFallbackPolling = () => {
      if (fallbackTimerRef.current) return;
      fallbackTimerRef.current = setInterval(invalidate, 30_000);
    };
    const stopFallbackPolling = () => {
      if (!fallbackTimerRef.current) return;
      clearInterval(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && refreshWhenVisibleRef.current) refresh(true);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    const channel = supabase
      .channel('christmas-tree:realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'christmas_ornaments' },
        invalidate
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'christmas_wishes' },
        invalidate
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'christmas_tree_strands' },
        invalidate
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'christmas_tree_events' },
        invalidate
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'christmas_exchange_gift_delivery_addresses' },
        invalidate
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'christmas_exchange_gift_assignments' },
        invalidate
      )
      .subscribe((nextStatus: REALTIME_SUBSCRIBE_STATES) => {
        if (nextStatus === 'SUBSCRIBED') {
          stopFallbackPolling();
          setStatus('connected');
          return;
        }
        if (
          nextStatus === 'CHANNEL_ERROR' ||
          nextStatus === 'TIMED_OUT' ||
          nextStatus === 'CLOSED'
        ) {
          startFallbackPolling();
          setStatus('fallback');
          return;
        }
        setStatus('connecting');
      });

    return () => {
      if (invalidationTimerRef.current) clearTimeout(invalidationTimerRef.current);
      stopFallbackPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      void supabase.removeChannel(channel);
    };
  }, [enabled, queryClient]);

  return status;
}
