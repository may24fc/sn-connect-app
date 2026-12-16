'use client';

import {
  type AccessGrantsState,
  type AccessManagerAdapter,
  AccessManagerDialog,
  type AccessSaveInput,
} from '@/components/access/AccessManagerDialog';
import {
  refreshUhpAccessPeople,
  useSetUhpAccessGrants,
  useUhpAccessPeople,
} from '@/hooks/useUhpAccess';
import type { UhpModule } from '@/lib/uhp';
import { Button } from '@hr-portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import { UserPlus } from 'lucide-react';
import { type ReactNode, useCallback, useState } from 'react';

function useUhpAccessGrantsState(enabled: boolean): AccessGrantsState {
  const query = useUhpAccessPeople(enabled);
  const client = useQueryClient();
  // True only when this reload's own fetch succeeded.
  const reload = useCallback(() => refreshUhpAccessPeople(client), [client]);
  return { data: query.data, isLoading: query.isLoading, error: query.error, reload };
}

function useUhpAccessSave(): (input: AccessSaveInput) => Promise<void> {
  const { mutateAsync } = useSetUhpAccessGrants();
  // A 409 rejects with AccessConflictError from the hook, already refreshed (or not).
  return useCallback(
    async (input: AccessSaveInput) => {
      await mutateAsync({
        userId: input.userId,
        expectedVersion: input.expectedVersion,
        scopes: input.scopeIds as Array<UhpModule>,
      });
    },
    [mutateAsync]
  );
}

/** UHP: per-module access (Outreach Tracker, Portal Reminders, Volume Points), no flags. */
export const uhpAccessAdapter: AccessManagerAdapter = {
  title: 'Manage UHP access',
  description: 'Choose the UHP workspace areas each person can use.',
  subject: 'UHP access',
  inlineSubject: 'UHP access',
  noun: { singular: 'area', plural: 'areas' },
  eligibility: {
    roles: ['employee', 'associate'],
    // Mirrors the server rule: not terminated or inactive.
    filters: { status: 'active,on_leave,pending_onboarding,awaiting_approval' },
  },
  useGrants: useUhpAccessGrantsState,
  useSave: useUhpAccessSave,
};

interface UhpAccessManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function UhpAccessManagerDialog({
  open,
  onOpenChange,
}: UhpAccessManagerDialogProps): ReactNode {
  return <AccessManagerDialog adapter={uhpAccessAdapter} open={open} onOpenChange={onOpenChange} />;
}

/**
 * Opens the UHP access manager, which covers every module. `module` and `label` say which
 * page the button sits on; the dialog no longer depends on them.
 */
export function UhpAccessManagerButton(_props: { module?: UhpModule; label?: string }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <UserPlus className="mr-2 h-4 w-4" />
        Manage access
      </Button>
      <UhpAccessManagerDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
