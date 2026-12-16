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
  fetchRevenueForecastAccessGrants,
  useGrantRevenueForecastAccess,
  useRevenueForecastAccessGrants,
  useRevokeRevenueForecastAccess,
} from '@/hooks/useRevenueForecastAccess';
import { queryKeys } from '@/lib/query-keys';
import { isMarketingOrFinanceDepartment } from '@/lib/revenue-forecast-access';
import { Button } from '@hr-portal/ui';
import { UserPlus } from 'lucide-react';
import { type ReactNode, useState } from 'react';

const SHOW_DEPARTMENT = { showDepartment: true };

function useRevenueForecastAccessGrantsState(enabled: boolean): AccessGrantsState {
  return useSingleScopeGrantsState(useRevenueForecastAccessGrants(enabled), SHOW_DEPARTMENT);
}

function useRevenueForecastAccessSave(): (input: AccessSaveInput) => Promise<void> {
  const grant = useGrantRevenueForecastAccess();
  const revoke = useRevokeRevenueForecastAccess();
  return useSingleScopeSave({
    grant: grant.mutateAsync,
    revoke: revoke.mutateAsync,
    queryKey: queryKeys.revenueForecast.accessGrants(),
    fetchGrants: fetchRevenueForecastAccessGrants,
  });
}

/**
 * Revenue Forecast: one yes/no grant for employee and associate accounts in the Marketing
 * or Finance department. The server still checks the department, and only super admins
 * can reach this dialog (the render site gates the button).
 */
export const revenueForecastAccessAdapter: AccessManagerAdapter = {
  title: 'Manage Revenue Forecast access',
  description:
    'Grant Marketing or Finance employee/associate accounts access to the SFO Revenue Forecast page: they can view forecasts and log monthly revenue without super-admin elevation.',
  subject: 'Revenue Forecast access',
  inlineSubject: 'Revenue Forecast access',
  noun: { singular: 'permission', plural: 'permissions' },
  eligibility: {
    roles: ['employee', 'associate'],
    // The server's own rule (a substring match on the department name), applied to every page.
    accept: (entry) => isMarketingOrFinanceDepartment(entry.department_name),
  },
  useGrants: useRevenueForecastAccessGrantsState,
  useSave: useRevenueForecastAccessSave,
};

interface RevenueForecastAccessManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function RevenueForecastAccessManagerDialog({
  open,
  onOpenChange,
}: RevenueForecastAccessManagerDialogProps): ReactNode {
  return (
    <AccessManagerDialog
      adapter={revenueForecastAccessAdapter}
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}

export function RevenueForecastAccessManagerButton(): ReactNode {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <UserPlus className="mr-1.5 h-4 w-4" />
        Grant Access
      </Button>
      <RevenueForecastAccessManagerDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
