import {
  type QueryClient,
  type QueryKey,
  hashKey,
  partialMatchKey,
  useIsMutating,
} from '@tanstack/react-query';

// ──────────────────────────────────────────────────────────────
// Concurrent optimistic mutations
// ──────────────────────────────────────────────────────────────
//
// Every optimistic mutation belongs to a *family*: the root query key of the
// list it changes (for example `queryKeys.notifications.all`). The family key
// is used verbatim as the mutation's `mutationKey`.
//
// Three rules keep concurrent mutations in one family from flickering:
//
// 1. Reconcile only when idle. `settleOptimistic` invalidates only when the
//    settling mutation is the last pending one in its family. TanStack calls
//    `onSettled` before it marks the mutation settled, so the settling
//    mutation still counts: `isMutating({ mutationKey }) === 1` means idle.
//    Invalidations requested by earlier settlers are queued and run then.
// 2. Roll back only when safe. A snapshot taken in `onMutate` is restored only
//    when no later mutation in the family has started since; otherwise the
//    restore would undo that mutation's optimistic change. When it is not
//    safe, the idle reconcile restores server truth instead.
// 3. No background refetch while the family is mutating. See
//    `isQueryFamilyMutating` (QueryClient defaults) and `useFamilyIdle`
//    (polling queries).

/** Opaque token returned by `beginOptimistic`; keep it in the mutation context. */
export type OptimisticToken = number;

type Reconcile = ReadonlyArray<QueryKey> | (() => unknown);

interface FamilyState {
  mutationKey: QueryKey;
  lastStarted: OptimisticToken;
  pendingReconcile: Array<Reconcile>;
}

let tokenSequence = 0;
const familiesByClient = new WeakMap<QueryClient, Map<string, FamilyState>>();

function familiesFor(queryClient: QueryClient): Map<string, FamilyState> {
  let families = familiesByClient.get(queryClient);
  if (!families) {
    families = new Map();
    familiesByClient.set(queryClient, families);
  }
  return families;
}

function familyState(queryClient: QueryClient, mutationKey: QueryKey): FamilyState {
  const families = familiesFor(queryClient);
  const hash = hashKey(mutationKey);
  let state = families.get(hash);
  if (!state) {
    state = { mutationKey, lastStarted: 0, pendingReconcile: [] };
    families.set(hash, state);
  }
  return state;
}

/**
 * Call at the start of `onMutate`, before the snapshot is taken. Returns a
 * token for `canRollback`.
 */
export function beginOptimistic(queryClient: QueryClient, mutationKey: QueryKey): OptimisticToken {
  tokenSequence += 1;
  familyState(queryClient, mutationKey).lastStarted = tokenSequence;
  return tokenSequence;
}

/**
 * Whether `onError` may restore the snapshot taken by the mutation that holds
 * `token`. False when a later mutation in the same family has started since
 * the snapshot, because restoring would erase that mutation's optimistic
 * change; the idle reconcile in `settleOptimistic` corrects the cache instead.
 */
export function canRollback(
  queryClient: QueryClient,
  mutationKey: QueryKey,
  token: OptimisticToken | undefined
): boolean {
  if (token === undefined) return false;
  return familyState(queryClient, mutationKey).lastStarted === token;
}

/**
 * Call from `onSettled`. Queues `reconcile` (query keys to invalidate, or a
 * callback that invalidates) and runs every queued reconcile for the family
 * only when the settling mutation is the last pending one in it.
 */
export function settleOptimistic(
  queryClient: QueryClient,
  mutationKey: QueryKey,
  reconcile: Reconcile
): Promise<void> {
  familyState(queryClient, mutationKey).pendingReconcile.push(reconcile);

  // `isMutating` matches mutation keys by prefix, so families can nest (for
  // example ['uhp'] and ['uhp', 'volume-points']). Drain every family with
  // queued work that is idle apart from the settling mutation itself, which
  // still counts as pending while `onSettled` runs.
  const queued: Array<Reconcile> = [];
  for (const family of familiesFor(queryClient).values()) {
    if (family.pendingReconcile.length === 0) continue;
    const self = partialMatchKey(mutationKey, family.mutationKey) ? 1 : 0;
    if (queryClient.isMutating({ mutationKey: family.mutationKey }) - self > 0) continue;
    queued.push(...family.pendingReconcile.splice(0));
  }

  const keys = new Map<string, QueryKey>();
  const work: Array<unknown> = [];
  for (const item of queued) {
    if (typeof item === 'function') {
      work.push(item());
    } else {
      for (const key of item) keys.set(hashKey(key), key);
    }
  }
  for (const key of keys.values()) {
    work.push(queryClient.invalidateQueries({ queryKey: key }));
  }
  return Promise.all(work).then(() => undefined);
}

/**
 * True while any mutation whose `mutationKey` is a prefix of `queryKey` is
 * pending. Used by the QueryClient defaults to skip mount, focus, and
 * reconnect refetches that would overwrite optimistic state with a server
 * response that predates the pending mutation.
 */
export function isQueryFamilyMutating(queryClient: QueryClient, queryKey: QueryKey): boolean {
  return (
    queryClient.isMutating({
      predicate: (mutation) => {
        const key = mutation.options.mutationKey;
        return key !== undefined && partialMatchKey(queryKey, key);
      },
    }) > 0
  );
}

/**
 * React hook: true when no mutation in the family is pending. Polling queries
 * use it to pause `refetchInterval` while the family is mutating:
 * `refetchInterval: familyIdle ? 30_000 : false`. The hook re-renders when the
 * pending count changes, so TanStack re-arms or clears the interval timer.
 */
export function useFamilyIdle(mutationKey: QueryKey): boolean {
  return useIsMutating({ mutationKey }) === 0;
}

// ──────────────────────────────────────────────────────────────
// Optimistic Mutation Helpers
// ──────────────────────────────────────────────────────────────

/**
 * Configuration for creating an optimistic mutation options object
 * compatible with TanStack Query's `useMutation`.
 */
export interface OptimisticMutationConfig<TData, TVariables> {
  /** The async function that performs the actual mutation (API call). */
  mutationFn: (variables: TVariables) => Promise<TData>;
  /**
   * Family key shared by every mutation that changes the same list, built
   * from `queryKeys` (usually the family's `all` key).
   */
  mutationKey: QueryKey;
  /** Query key(s) to invalidate after the family settles. */
  queryKey: QueryKey | QueryKey[];
  /**
   * Optional function to compute optimistic data from the current cache and the
   * variables being sent. Return the new cache value, or `undefined` to skip
   * the optimistic update for that key.
   */
  optimisticUpdate?: (currentData: unknown, variables: TVariables) => unknown;
  /** Additional query keys to cancel before applying the optimistic update. */
  additionalCancelKeys?: QueryKey[];
  /** Callback invoked when the mutation succeeds. */
  onSuccessCallback?: (data: TData, variables: TVariables) => void;
  /** Callback invoked when the mutation errors. */
  onErrorCallback?: (error: Error, variables: TVariables) => void;
}

export interface OptimisticMutationContext {
  previousData: Map<string, unknown>;
  token: OptimisticToken;
}

/**
 * Builds a TanStack Query `useMutation` options object that implements the
 * Optimistic UI pattern with the concurrency rules above:
 *
 * 1. **onMutate** — cancels in-flight queries, snapshots the cache, applies
 *    the optimistic update.
 * 2. **onError** — rolls back the cache to the snapshot when safe.
 * 3. **onSettled** — invalidates the affected queries once the family is idle.
 *
 * Usage:
 * ```ts
 * const mutation = useMutation(
 *   createOptimisticMutation<MyData, MyVars>(queryClient, {
 *     mutationFn: (vars) => api.update(vars),
 *     mutationKey: queryKeys.items.all,
 *     queryKey: queryKeys.items.all,
 *     optimisticUpdate: (old, vars) => ({ ...old, ...vars }),
 *   })
 * );
 * ```
 */
export function createOptimisticMutation<TData, TVariables>(
  queryClient: QueryClient,
  config: OptimisticMutationConfig<TData, TVariables>
) {
  const {
    mutationFn,
    mutationKey,
    queryKey,
    optimisticUpdate,
    additionalCancelKeys,
    onSuccessCallback,
    onErrorCallback,
  } = config;

  // Normalise queryKey to an array of keys
  const queryKeys: QueryKey[] = Array.isArray(queryKey[0]) ? (queryKey as QueryKey[]) : [queryKey];

  return {
    mutationFn,
    mutationKey,

    onMutate: async (variables: TVariables): Promise<OptimisticMutationContext> => {
      const token = beginOptimistic(queryClient, mutationKey);

      // 1. Cancel any in-flight queries for the affected keys
      const cancelPromises = queryKeys.map((key) => queryClient.cancelQueries({ queryKey: key }));
      if (additionalCancelKeys) {
        for (const key of additionalCancelKeys) {
          cancelPromises.push(queryClient.cancelQueries({ queryKey: key }));
        }
      }
      await Promise.all(cancelPromises);

      // 2. Snapshot current cache values for rollback
      const previousData = new Map<string, unknown>();
      for (const key of queryKeys) {
        previousData.set(JSON.stringify(key), queryClient.getQueryData(key));
      }

      // 3. Apply optimistic update if provided
      if (optimisticUpdate) {
        for (const key of queryKeys) {
          const current = queryClient.getQueryData(key);
          const next = optimisticUpdate(current, variables);
          if (next !== undefined) {
            queryClient.setQueryData(key, next);
          }
        }
      }

      return { previousData, token };
    },

    onError: (
      _error: Error,
      _variables: TVariables,
      context: OptimisticMutationContext | undefined
    ) => {
      // Rollback to snapshots unless a later family mutation has started
      if (context && canRollback(queryClient, mutationKey, context.token)) {
        for (const [keyStr, data] of context.previousData) {
          const key = JSON.parse(keyStr) as QueryKey;
          queryClient.setQueryData(key, data);
        }
      }
      if (onErrorCallback) {
        onErrorCallback(_error, _variables);
      }
    },

    onSuccess: (data: TData, variables: TVariables) => {
      if (onSuccessCallback) {
        onSuccessCallback(data, variables);
      }
    },

    onSettled: () => {
      void settleOptimistic(queryClient, mutationKey, queryKeys);
    },
  };
}

// ──────────────────────────────────────────────────────────────
// Toast-Integrated Mutation Helper
// ──────────────────────────────────────────────────────────────

/**
 * Toast control interface matching the `useToast()` hook from `@hr-portal/ui`.
 */
export interface ToastController {
  addToast: (toast: {
    title?: string;
    description?: string;
    variant?: 'default' | 'success' | 'error' | 'warning';
    duration?: number;
  }) => string;
  updateToast: (
    id: string,
    toast: {
      title?: string;
      description?: string;
      variant?: 'default' | 'success' | 'error' | 'warning';
      duration?: number;
    }
  ) => void;
  removeToast: (id: string) => void;
}

export interface ToastMutationMessages {
  /** Shown immediately when the mutation starts. Default: "Saving..." */
  loading?: string;
  /** Shown on success. Default: "Saved" */
  success?: string;
  /** Shown on error. Default: "Failed" */
  error?: string;
  /** Optional description for the success toast. */
  successDescription?: string;
  /** If true, the error message from the server is shown as the description. Default: true */
  showErrorDetail?: boolean;
}

/**
 * Wraps a `mutateAsync` call with a loading → success/error toast transition.
 *
 * This solves the "Ghost Success" bug by:
 * 1. Showing a persistent "Saving…" toast immediately
 * 2. Only transitioning to "Saved" or "Failed" when the promise fully resolves/rejects
 * 3. Never showing "Failed" for timeouts while the mutation is still pending
 *
 * Usage:
 * ```ts
 * const { addToast, updateToast, removeToast } = useToast();
 * const mutation = useMutation({ ... });
 *
 * const handleSave = async () => {
 *   await toastMutation(
 *     { addToast, updateToast, removeToast },
 *     () => mutation.mutateAsync(data),
 *     { loading: 'Saving report...', success: 'Report saved', error: 'Failed to save report' }
 *   );
 * };
 * ```
 */
export async function toastMutation<T>(
  toast: ToastController,
  mutationFn: () => Promise<T>,
  messages: ToastMutationMessages = {}
): Promise<T | undefined> {
  const {
    loading = 'Saving...',
    success = 'Saved',
    error = 'Failed',
    successDescription,
    showErrorDetail = true,
  } = messages;

  // Show a persistent loading toast (duration 0 = stays until updated)
  const toastId = toast.addToast({
    title: loading,
    variant: 'default',
    duration: 0,
  });

  try {
    const result = await mutationFn();

    // Transition to success
    toast.updateToast(toastId, {
      title: success,
      ...(successDescription != null ? { description: successDescription } : {}),
      variant: 'success',
      duration: 3000,
    });

    return result;
  } catch (err) {
    const errorMessage = showErrorDetail && err instanceof Error ? err.message : undefined;

    // Transition to error
    toast.updateToast(toastId, {
      title: error,
      ...(errorMessage != null ? { description: errorMessage } : {}),
      variant: 'error',
      duration: 5000,
    });

    return undefined;
  }
}

/**
 * Creates a mutation handler that integrates with the toast system.
 * Returns a function that can be used as an onClick/onSubmit handler.
 *
 * Usage:
 * ```ts
 * const handleSave = createToastMutationHandler(
 *   toast,
 *   (data: FormData) => mutation.mutateAsync(data),
 *   {
 *     loading: 'Creating employee...',
 *     success: 'Employee created',
 *     error: 'Failed to create employee',
 *   }
 * );
 * ```
 */
export function createToastMutationHandler<TVariables, TResult>(
  toast: ToastController,
  mutationFn: (variables: TVariables) => Promise<TResult>,
  messages: ToastMutationMessages = {}
): (variables: TVariables) => Promise<TResult | undefined> {
  return (variables: TVariables) => toastMutation(toast, () => mutationFn(variables), messages);
}
