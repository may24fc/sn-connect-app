'use client';

import {
  type AccessDraft,
  type AccessNoun,
  type AccessScope,
  scopeSummary,
  selectAllState,
} from '@/components/access/access-manager-model';
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@hr-portal/ui';
import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';

interface AccessScopeMenuProps {
  personName: string;
  scopes: ReadonlyArray<AccessScope>;
  draft: AccessDraft;
  noun: AccessNoun;
  disabled?: boolean;
  /** Extra attributes for the trigger button, e.g. a focus marker. */
  triggerProps?: Readonly<Record<`data-${string}`, string>>;
  onToggleScope: (scopeId: string, checked: boolean) => void;
  onSetAll: (checked: boolean) => void;
}

/** Keeps the menu open while ticking several scopes. */
function keepOpen(event: Event): void {
  event.preventDefault();
}

/**
 * Form-style multi-select of a person's scopes: "Select all" first (indeterminate
 * when some are ticked), then every active scope. Built on the shared
 * DropdownMenu checkbox items; not MultiSelectFilter, which is a filter control.
 */
export function AccessScopeMenu({
  personName,
  scopes,
  draft,
  noun,
  disabled = false,
  triggerProps,
  onToggleScope,
  onSetAll,
}: AccessScopeMenuProps): ReactNode {
  const allState = selectAllState(
    draft,
    scopes.map((scope) => scope.id)
  );

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full justify-between gap-2 sm:w-56"
          {...triggerProps}
        >
          <span className="truncate">
            <span className="sr-only">{`${noun.plural} for ${personName}: `}</span>
            {scopeSummary(draft, scopes, noun)}
          </span>
          <ChevronDown className="h-4 w-4 shrink-0 opacity-60" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuCheckboxItem
          checked={allState}
          onCheckedChange={(checked) => onSetAll(checked === true)}
          onSelect={keepOpen}
        >
          Select all
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        {scopes.map((scope) => (
          <DropdownMenuCheckboxItem
            key={scope.id}
            checked={Object.prototype.hasOwnProperty.call(draft, scope.id)}
            onCheckedChange={(checked) => onToggleScope(scope.id, checked === true)}
            onSelect={keepOpen}
          >
            {scope.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
