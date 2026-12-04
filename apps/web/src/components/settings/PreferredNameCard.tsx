'use client';

import { useAuth } from '@/contexts/AuthContext';
import { useMyPreferredName, useUpdatePreferredName } from '@/hooks/useEmployees';
import { PREFERRED_NAME_MAX_LENGTH, buildPreferredDisplayName } from '@/lib/user-display';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  useToast,
} from '@hr-portal/ui';
import { Loader2 } from 'lucide-react';
import type { FormEvent, ReactNode } from 'react';
import { useEffect, useState } from 'react';

/** Self-service setting for the first name Control Hub uses in casual references. */
export function PreferredNameCard(): ReactNode {
  const { user, refreshUser } = useAuth();
  const { addToast } = useToast();
  const query = useMyPreferredName(Boolean(user?.id));
  const updatePreferredName = useUpdatePreferredName();
  const [value, setValue] = useState('');

  const saved = query.data?.preferredName ?? '';
  useEffect(() => {
    setValue(saved);
  }, [saved]);

  const employeeId = query.data?.employeeId ?? null;
  const trimmed = value.trim();
  const hasChanges = trimmed !== saved;
  const preview = buildPreferredDisplayName(
    trimmed,
    query.data?.firstName ?? null,
    query.data?.lastName ?? null
  );

  const save = async (preferredName: string | null): Promise<void> => {
    if (!employeeId) return;
    try {
      await updatePreferredName.mutateAsync({ employeeId, preferredName });
      await refreshUser();
      addToast({
        title: preferredName ? 'Preferred name saved' : 'Preferred name cleared',
        variant: 'success',
      });
    } catch (error) {
      addToast({
        title: 'Failed to save preferred name',
        description: error instanceof Error ? error.message : 'Please try again.',
        variant: 'error',
      });
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (hasChanges) void save(trimmed || null);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Preferred name</CardTitle>
        <CardDescription>
          The name colleagues see in tickets, tasks, the directory, and notifications. Payroll,
          invoices, and contracts keep your legal name.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {query.isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading...
          </div>
        ) : query.isError ? (
          <p className="text-sm text-muted-foreground">
            Unable to load your preferred name right now.
          </p>
        ) : !employeeId ? (
          <p className="text-sm text-muted-foreground">
            A preferred name is available once your employee profile is set up.
          </p>
        ) : (
          <form className="space-y-3" onSubmit={handleSubmit}>
            <div className="space-y-2">
              <Label htmlFor="preferred-name">Preferred first name</Label>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input
                  id="preferred-name"
                  className="sm:max-w-xs"
                  maxLength={PREFERRED_NAME_MAX_LENGTH}
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  placeholder={query.data?.firstName ?? 'e.g. LJ'}
                  disabled={updatePreferredName.isPending}
                />
                <div className="flex gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    disabled={!hasChanges || updatePreferredName.isPending}
                  >
                    {updatePreferredName.isPending ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Saving...
                      </>
                    ) : (
                      'Save name'
                    )}
                  </Button>
                  {saved ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={updatePreferredName.isPending}
                      onClick={() => void save(null)}
                    >
                      Use legal name
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
            <p className="text-sm text-muted-foreground">
              Shown as{' '}
              <span className="font-medium text-zinc-900 dark:text-zinc-100">
                {preview || 'your legal name'}
              </span>
            </p>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
