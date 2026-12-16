'use client';

import {
  type AccessGrantsState,
  type AccessManagerAdapter,
  AccessManagerDialog,
  type AccessSaveInput,
} from '@/components/access/AccessManagerDialog';
import {
  useSingleScopeGrantsState,
  useSingleScopeSave,
} from '@/components/access/single-scope-access';
import {
  fetchAiSpendingAccessGrants,
  useAiSpendingAccessGrants,
  useGrantAiSpendingAccess,
  useRevokeAiSpendingAccess,
} from '@/hooks/useAiSpendingAccess';
import { queryKeys } from '@/lib/query-keys';
import { Button } from '@hr-portal/ui';
import { UserPlus } from 'lucide-react';
import { type ReactNode, useState } from 'react';

function useAiSpendingAccessGrantsState(enabled: boolean): AccessGrantsState {
  return useSingleScopeGrantsState(useAiSpendingAccessGrants(enabled));
}

function useAiSpendingAccessSave(): (input: AccessSaveInput) => Promise<void> {
  const grant = useGrantAiSpendingAccess();
  const revoke = useRevokeAiSpendingAccess();
  return useSingleScopeSave({
    grant: grant.mutateAsync,
    revoke: revoke.mutateAsync,
    queryKey: queryKeys.aiSpending.accessGrants(),
    fetchGrants: fetchAiSpendingAccessGrants,
  });
}

/** AI Spending: one yes/no grant for active employee and associate accounts. */
export const aiSpendingAccessAdapter: AccessManagerAdapter = {
  title: 'Manage AI Spending access',
  description:
    'Grant active employee or associate users access to log AI expenses and add subcategories in the AI Spending Tracker. Admins and super admins always have access.',
  subject: 'AI Spending access',
  inlineSubject: 'AI Spending access',
  noun: { singular: 'permission', plural: 'permissions' },
  eligibility: { roles: ['employee', 'associate'], filters: { status: 'active' } },
  useGrants: useAiSpendingAccessGrantsState,
  useSave: useAiSpendingAccessSave,
};

interface AiSpendingAccessManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * The access manager content. It used to render inline (without a dialog); the shared
 * manager is a dialog, so the panel now takes the same `open` / `onOpenChange` props.
 */
export function AiSpendingAccessManagerPanel({
  open,
  onOpenChange,
}: AiSpendingAccessManagerDialogProps): ReactNode {
  return (
    <AccessManagerDialog
      adapter={aiSpendingAccessAdapter}
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}

export function AiSpendingAccessManagerDialog({
  open,
  onOpenChange,
}: AiSpendingAccessManagerDialogProps): ReactNode {
  return <AiSpendingAccessManagerPanel open={open} onOpenChange={onOpenChange} />;
}

export function AiSpendingAccessManagerButton(): ReactNode {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <UserPlus className="mr-1.5 h-4 w-4" />
        Grant access
      </Button>
      <AiSpendingAccessManagerDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
