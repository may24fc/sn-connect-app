'use client';

import type {
  AccessDraft,
  AccessFlagDefinition,
  AccessScope,
} from '@/components/access/access-manager-model';
import { Checkbox, Label } from '@hr-portal/ui';
import type { ReactNode } from 'react';

interface AccessScopeFlagsProps {
  idPrefix: string;
  scopes: ReadonlyArray<AccessScope>;
  draft: AccessDraft;
  flags: ReadonlyArray<AccessFlagDefinition>;
  /** Untouched scopes loaded with every flag off: shown with a "No permissions" note. */
  legacyEmptyScopeIds: ReadonlyArray<string>;
  disabled?: boolean;
  onFlagChange: (scopeId: string, flagKey: string, value: boolean) => void;
}

/**
 * The per-scope permission flags of one row, one line per ticked scope. They sit
 * under the row rather than inside the scope menu: interactive controls nested in
 * a menu checkbox item break its accessibility contract.
 */
export function AccessScopeFlags({
  idPrefix,
  scopes,
  draft,
  flags,
  legacyEmptyScopeIds,
  disabled = false,
  onFlagChange,
}: AccessScopeFlagsProps): ReactNode {
  const ticked = scopes.filter((scope) => draft[scope.id] !== undefined);
  if (ticked.length === 0 || flags.length === 0) return null;
  const legacy = new Set(legacyEmptyScopeIds);

  return (
    <ul className="space-y-2 border-t border-border pt-3">
      {ticked.map((scope) => {
        const values = draft[scope.id] ?? {};
        return (
          <li
            key={scope.id}
            className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
          >
            <span className="flex items-center gap-2 text-sm font-medium text-foreground">
              {scope.label}
              {legacy.has(scope.id) ? (
                <span className="text-xs font-normal text-amber-700 dark:text-amber-400">
                  No permissions
                </span>
              ) : null}
            </span>
            <span className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {flags.map((flag) => {
                const id = `${idPrefix}-${scope.id}-${flag.key}`;
                return (
                  <span key={flag.key} className="flex items-center gap-2">
                    <Checkbox
                      id={id}
                      checked={Boolean(values[flag.key])}
                      disabled={disabled}
                      onCheckedChange={(checked) =>
                        onFlagChange(scope.id, flag.key, checked === true)
                      }
                    />
                    <Label htmlFor={id} className="text-sm font-normal">
                      <span className="sr-only">{`${scope.label}: `}</span>
                      {flag.label}
                    </Label>
                  </span>
                );
              })}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
