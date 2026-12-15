'use client';

import {
  type AccessGrantsState,
  type AccessManagerAdapter,
  AccessManagerDialog,
  type AccessSaveInput,
} from '@/components/access/AccessManagerDialog';
import {
  refreshMarketingAccessPeople,
  useMarketingAccessPeople,
  useSetMarketingAccessGrants,
} from '@/hooks/useMarketingAccess';
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useMemo } from 'react';

const CAN_SUBMIT = 'canSubmit';
const CAN_VIEW_OVERVIEW = 'canViewOverview';

function useMarketingAccessGrantsState(enabled: boolean): AccessGrantsState {
  const query = useMarketingAccessPeople(enabled);
  const data = useMemo(() => {
    if (!query.data) return undefined;
    return {
      scopes: query.data.scopes,
      people: query.data.people.map((person) => ({
        ...person,
        grants: person.grants.map((grant) => ({
          scopeId: grant.scopeId,
          flags: { [CAN_SUBMIT]: grant.canSubmit, [CAN_VIEW_OVERVIEW]: grant.canViewOverview },
        })),
      })),
    };
  }, [query.data]);
  const client = useQueryClient();
  // True only when this reload's own fetch succeeded.
  const reload = useCallback(() => refreshMarketingAccessPeople(client), [client]);
  return { data, isLoading: query.isLoading, error: query.error, reload };
}

function useMarketingAccessSave(): (input: AccessSaveInput) => Promise<void> {
  const { mutateAsync } = useSetMarketingAccessGrants();
  // A 409 rejects with AccessConflictError from the hook, already refreshed (or not).
  return useCallback(
    async (input: AccessSaveInput) => {
      await mutateAsync({
        userId: input.userId,
        expectedVersion: input.expectedVersion,
        grants: input.scopeIds.map((platformId) => ({
          platformId,
          canSubmit: Boolean(input.draft[platformId]?.[CAN_SUBMIT]),
          canViewOverview: Boolean(input.draft[platformId]?.[CAN_VIEW_OVERVIEW]),
        })),
      });
    },
    [mutateAsync]
  );
}

/** Ad Spend: per-platform access with "Add entries" and "See overview" per platform. */
export const marketingAdSpendAccessAdapter: AccessManagerAdapter = {
  title: 'Manage ad spend access',
  description:
    'Choose the ad spend platforms each person can use, and what they can do on each one.',
  subject: 'Ad spend access',
  noun: { singular: 'platform', plural: 'platforms' },
  flags: [
    { key: CAN_SUBMIT, label: 'Add entries' },
    { key: CAN_VIEW_OVERVIEW, label: 'See overview' },
  ],
  eligibility: { roles: ['employee', 'associate'] },
  useGrants: useMarketingAccessGrantsState,
  useSave: useMarketingAccessSave,
};

interface MarketingAdSpendAccessManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function MarketingAdSpendAccessManagerDialog({
  open,
  onOpenChange,
}: MarketingAdSpendAccessManagerDialogProps): ReactNode {
  return (
    <AccessManagerDialog
      adapter={marketingAdSpendAccessAdapter}
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}
