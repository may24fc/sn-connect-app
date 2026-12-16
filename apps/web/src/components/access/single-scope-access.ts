'use client';

import type {
  AccessGrantsState,
  AccessManagerData,
  AccessManagerPerson,
  AccessSaveInput,
} from '@/components/access/AccessManagerDialog';
import { AccessConflictError, SINGLE_SCOPE_ID } from '@/components/access/access-manager-model';
import { getApiErrorStatus } from '@/lib/api-error';
import {
  type QueryClient,
  type QueryKey,
  type UseQueryResult,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

/** The fields every single-scope grants GET (ATS, Revenue Forecast, AI Spending) returns per member. */
export interface SingleScopeGrantRecord {
  userId: string;
  fullName: string | null;
  email: string | null;
  role: string | null;
  position: string | null;
  department: string | null;
  avatarUrl?: string | null | undefined;
}

interface SingleScopeDataOptions {
  /** Show the department where the row shows the position (Revenue Forecast is department-scoped). */
  showDepartment?: boolean | undefined;
}

/**
 * Maps a single-scope feature's grants onto the shared dialog's people list. Each
 * member holds the one implicit scope and no flags; the server's list has no version
 * token, so `version` is null (single-scope saves are single statements, not a set).
 */
export function toSingleScopeAccessData(
  records: ReadonlyArray<SingleScopeGrantRecord>,
  options: SingleScopeDataOptions = {}
): AccessManagerData {
  const people: AccessManagerPerson[] = records.map((record) => ({
    userId: record.userId,
    fullName: record.fullName ?? record.email ?? 'Unknown user',
    email: record.email,
    avatarUrl: record.avatarUrl ?? null,
    role: record.role,
    position: options.showDepartment ? (record.department ?? record.position) : record.position,
    departmentName: record.department,
    version: null,
    grants: [{ scopeId: SINGLE_SCOPE_ID }],
  }));
  people.sort((a, b) => a.fullName.localeCompare(b.fullName));
  return { people };
}

/** Adapts a feature's grants query to the shared dialog's `useGrants` state. */
export function useSingleScopeGrantsState(
  query: UseQueryResult<{ data: ReadonlyArray<SingleScopeGrantRecord> }>,
  options: SingleScopeDataOptions = {}
): AccessGrantsState {
  const records = query.data?.data;
  const showDepartment = options.showDepartment;
  const data = useMemo(
    () => (records ? toSingleScopeAccessData(records, { showDepartment }) : undefined),
    [records, showDepartment]
  );
  const { refetch } = query;
  // True only when this refetch itself succeeded (a failed one leaves the old data showing).
  const reload = useCallback(async () => (await refetch()).isSuccess, [refetch]);
  return { data, isLoading: query.isLoading, error: query.error, reload };
}

export interface SingleScopeSaveActions {
  /** POST: grant the one scope. */
  grant: (userId: string) => Promise<unknown>;
  /** DELETE: revoke it. */
  revoke: (userId: string) => Promise<unknown>;
  /** Refetches the grants; resolves true only when fresh data was loaded. */
  reload: () => Promise<boolean>;
}

/**
 * Single-scope Save: a draft that holds the scope is "Grant access" (the existing
 * POST), an empty draft is "Remove access" (the existing DELETE). The mutations are
 * server-confirmed and refetch the grants whether they succeed or fail, so by the time
 * this rejects the list already shows the server's state: that is what makes a revoke
 * of a grant that no longer exists (a 500 on ATS and AI Spending) recover cleanly.
 * A 409 (already granted by someone else) becomes the dialog's conflict notice.
 */
export async function saveSingleScopeAccess(
  input: Pick<AccessSaveInput, 'userId' | 'draft'>,
  actions: SingleScopeSaveActions
): Promise<void> {
  const removing = Object.keys(input.draft).length === 0;
  try {
    await (removing ? actions.revoke(input.userId) : actions.grant(input.userId));
  } catch (error) {
    if (getApiErrorStatus(error) === 409) {
      throw new AccessConflictError(await actions.reload());
    }
    throw error;
  }
}

/**
 * Refetches a grants query and resolves true only if THIS fetch succeeded. A fetch
 * already in flight is cancelled first, so an earlier one (which may predate the
 * change being checked for) never counts as the refresh.
 */
export async function refreshGrantsQuery(
  client: QueryClient,
  queryKey: QueryKey,
  queryFn: () => Promise<unknown>
): Promise<boolean> {
  await client.cancelQueries({ queryKey });
  try {
    await client.fetchQuery({ queryKey, queryFn, staleTime: 0, retry: false });
    return true;
  } catch {
    return false;
  }
}

interface SingleScopeSaveConfig {
  grant: (userId: string) => Promise<unknown>;
  revoke: (userId: string) => Promise<unknown>;
  /** The feature's grants query, refetched to tell whether a 409 notice can claim fresh data. */
  queryKey: QueryKey;
  fetchGrants: () => Promise<unknown>;
}

/** The `useSave` hook of a single-scope adapter, over the feature's grant and revoke mutations. */
export function useSingleScopeSave(
  config: SingleScopeSaveConfig
): (input: AccessSaveInput) => Promise<void> {
  const client = useQueryClient();
  const { grant, revoke, queryKey, fetchGrants } = config;
  return useCallback(
    (input: AccessSaveInput) =>
      saveSingleScopeAccess(input, {
        grant,
        revoke,
        reload: () => refreshGrantsQuery(client, queryKey, fetchGrants),
      }),
    [client, grant, revoke, queryKey, fetchGrants]
  );
}
