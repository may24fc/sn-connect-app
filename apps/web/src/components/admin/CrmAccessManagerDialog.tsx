'use client';

import {
  type AccessGrantsState,
  type AccessManagerAdapter,
  AccessManagerDialog,
  type AccessSaveInput,
} from '@/components/access/AccessManagerDialog';
import {
  type CrmTrackerKey,
  refreshCrmAccessPeople,
  useCrmAccessPeople,
  useSetCrmAccessGrants,
} from '@/hooks/useCrmAccess';
import { isCrmMarketingDepartment } from '@/lib/access/department-rules';
import { Button } from '@hr-portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import { UserPlus } from 'lucide-react';
import { type ReactNode, useCallback, useState } from 'react';

function useCrmAccessGrantsState(enabled: boolean): AccessGrantsState {
  const query = useCrmAccessPeople(enabled);
  const client = useQueryClient();
  // True only when this reload's own fetch succeeded.
  const reload = useCallback(() => refreshCrmAccessPeople(client), [client]);
  return { data: query.data, isLoading: query.isLoading, error: query.error, reload };
}

function useCrmAccessSave(): (input: AccessSaveInput) => Promise<void> {
  const { mutateAsync } = useSetCrmAccessGrants();
  // A 409 rejects with AccessConflictError from the hook, already refreshed (or not).
  return useCallback(
    async (input: AccessSaveInput) => {
      await mutateAsync({
        userId: input.userId,
        expectedVersion: input.expectedVersion,
        scopes: input.scopeIds as Array<CrmTrackerKey>,
      });
    },
    [mutateAsync]
  );
}

/**
 * CRM: per-tracker access (Meta Leads, Google Ads Leads, SN Tech Inquiries), no flags.
 * Only Marketing employees and associates can be added; the server enforces the same rule
 * (`set_crm_access_grants`), and removing access always works.
 */
export const crmAccessAdapter: AccessManagerAdapter = {
  title: 'Manage CRM access',
  description: 'Choose the CRM trackers each Marketing team member can use.',
  subject: 'CRM access',
  inlineSubject: 'CRM access',
  noun: { singular: 'tracker', plural: 'trackers' },
  eligibility: {
    roles: ['employee', 'associate'],
    // Pre-filters the picker with the server's rule (`crm_department_is_marketing`, a
    // substring match); the crm_access_grants trigger decides.
    accept: (entry) => isCrmMarketingDepartment(entry.department_name),
  },
  useGrants: useCrmAccessGrantsState,
  useSave: useCrmAccessSave,
};

interface CrmAccessManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CrmAccessManagerDialog({
  open,
  onOpenChange,
}: CrmAccessManagerDialogProps): ReactNode {
  return <AccessManagerDialog adapter={crmAccessAdapter} open={open} onOpenChange={onOpenChange} />;
}

/** Opens the CRM access manager with all three trackers. Render it for admins only. */
export function CrmAccessManagerButton(): ReactNode {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        <UserPlus className="mr-1.5 h-4 w-4" />
        Manage CRM access
      </Button>
      <CrmAccessManagerDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
