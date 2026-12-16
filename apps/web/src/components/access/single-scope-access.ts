'use client';

import type {
  AccessGrantsState,
  AccessManagerData,
  AccessManagerPerson,
  AccessSaveInput,
} from '@/components/access/AccessManagerDialog';
import { SINGLE_SCOPE_ID } from '@/components/access/access-manager-model';
import type { UseQueryResult } from '@tanstack/react-query';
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
  const people: Array<AccessManagerPerson> = records.map((record) => ({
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
}

/**
 * Single-scope Save: a draft that holds the scope is "Grant access" (the existing POST), an
 * empty draft is "Remove access" (the existing DELETE). The mutations are server-confirmed:
 * they settle only after a read that started after the write, whether it succeeded or failed,
 * so by the time this rejects the list already shows the server's state. That is what makes a
 * revoke of a grant that no longer exists (a 500 on ATS and AI Spending) recover cleanly. A 409
 * (already granted by someone else) rejects from the mutation as `AccessConflictError`, which
 * the dialog shows as its conflict notice.
 */
export function saveSingleScopeAccess(
  input: Pick<AccessSaveInput, 'userId' | 'draft'>,
  actions: SingleScopeSaveActions
): Promise<unknown> {
  const removing = Object.keys(input.draft).length === 0;
  return removing ? actions.revoke(input.userId) : actions.grant(input.userId);
}

/** The `useSave` hook of a single-scope adapter, over the feature's grant and revoke mutations. */
export function useSingleScopeSave(
  actions: SingleScopeSaveActions
): (input: AccessSaveInput) => Promise<void> {
  const { grant, revoke } = actions;
  return useCallback(
    async (input: AccessSaveInput) => {
      await saveSingleScopeAccess(input, { grant, revoke });
    },
    [grant, revoke]
  );
}
