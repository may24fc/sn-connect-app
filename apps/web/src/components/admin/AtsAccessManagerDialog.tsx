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
  fetchAtsAccessGrants,
  useAtsAccessGrants,
  useGrantAtsAccess,
  useRevokeAtsAccess,
} from '@/hooks/useAtsAccess';
import { queryKeys } from '@/lib/query-keys';
import { Button } from '@hr-portal/ui';
import { UserPlus } from 'lucide-react';
import { type ReactNode, useState } from 'react';

function useAtsAccessGrantsState(enabled: boolean): AccessGrantsState {
  return useSingleScopeGrantsState(useAtsAccessGrants(enabled));
}

function useAtsAccessSave(): (input: AccessSaveInput) => Promise<void> {
  const grant = useGrantAtsAccess();
  const revoke = useRevokeAtsAccess();
  return useSingleScopeSave({
    grant: grant.mutateAsync,
    revoke: revoke.mutateAsync,
    queryKey: queryKeys.ats.accessGrants(),
    fetchGrants: fetchAtsAccessGrants,
  });
}

/** ATS: one yes/no grant (full ATS permissions) for employee and associate accounts. */
export const atsAccessAdapter: AccessManagerAdapter = {
  title: 'Manage ATS access',
  description:
    'Grant employee or associate accounts full ATS permissions (Recruitment, Jobs, applications, hiring and archive) without changing their primary role.',
  subject: 'ATS access',
  inlineSubject: 'ATS access',
  noun: { singular: 'permission', plural: 'permissions' },
  eligibility: { roles: ['employee', 'associate'] },
  useGrants: useAtsAccessGrantsState,
  useSave: useAtsAccessSave,
};

interface AtsAccessManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function AtsAccessManagerDialog({
  open,
  onOpenChange,
}: AtsAccessManagerDialogProps): ReactNode {
  return <AccessManagerDialog adapter={atsAccessAdapter} open={open} onOpenChange={onOpenChange} />;
}

export function AtsAccessManagerButton(): ReactNode {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <UserPlus className="mr-1.5 h-4 w-4" />
        ATS access
      </Button>
      <AtsAccessManagerDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
