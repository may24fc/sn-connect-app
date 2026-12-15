'use client';

import { AccessScopeFlags } from '@/components/access/AccessScopeFlags';
import { AccessScopeMenu } from '@/components/access/AccessScopeMenu';
import {
  type AccessDraft,
  type AccessFlagDefinition,
  type AccessNoun,
  type AccessScope,
  legacyEmptyScopes,
  setAllScopes,
  setScopeFlag,
  toggleScope,
} from '@/components/access/access-manager-model';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PersonIdentity,
  RowActionsTrigger,
  formatPersonRole,
} from '@hr-portal/ui';
import { Loader2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';

export interface AccessRowPerson {
  userId: string;
  fullName: string;
  email: string | null;
  avatarUrl: string | null;
  role: string | null;
  position: string | null;
}

export interface AccessRowStatus {
  pending?: boolean;
  /** Inline failure; the row stays dirty so the admin can retry. */
  error?: string;
}

/** Marks the control that takes focus when a new row appears. */
const AUTOFOCUS_ATTR = 'data-access-row-autofocus';

interface AccessPersonRowProps {
  person: AccessRowPerson;
  isNew: boolean;
  isDirty: boolean;
  /** Multi-scope only: the active scopes. Absent for single-scope features. */
  scopes?: ReadonlyArray<AccessScope> | undefined;
  noun: AccessNoun;
  flags: ReadonlyArray<AccessFlagDefinition>;
  loaded: AccessDraft;
  draft: AccessDraft;
  blockReason: string | null;
  status: AccessRowStatus;
  onDraftChange: (draft: AccessDraft) => void;
  onSave: () => void;
  onCancel: () => void;
  onRemoveAll: () => void;
  /** Moves focus to the row's first control once (scope menu, or "Grant access"). */
  autoFocusControl?: boolean;
  onAutoFocused?: () => void;
}

export function AccessPersonRow({
  person,
  isNew,
  isDirty,
  scopes,
  noun,
  flags,
  loaded,
  draft,
  blockReason,
  status,
  onDraftChange,
  onSave,
  onCancel,
  onRemoveAll,
  autoFocusControl = false,
  onAutoFocused,
}: AccessPersonRowProps): ReactNode {
  const controlsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!autoFocusControl) return;
    controlsRef.current?.querySelector<HTMLElement>(`[${AUTOFOCUS_ATTR}]`)?.focus();
    onAutoFocused?.();
  }, [autoFocusControl, onAutoFocused]);

  const flagKeys = flags.map((flag) => flag.key);
  const pending = Boolean(status.pending);
  const isMultiScope = scopes !== undefined;
  const reasonId = `access-row-${person.userId}-reason`;
  const saveLabel = isNew && !isMultiScope ? 'Grant access' : 'Save';
  const showSave = isNew || isDirty;

  return (
    <li
      className="space-y-3 rounded-lg border border-border bg-card/70 px-4 py-3"
      aria-busy={pending || undefined}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <PersonIdentity
          name={person.fullName}
          avatarUrl={person.avatarUrl}
          meta={[person.email ?? 'No email', formatPersonRole(person.role), person.position]}
          nameClassName="text-foreground"
        />
        <div
          ref={controlsRef}
          className="flex flex-wrap items-center gap-2 sm:flex-nowrap sm:justify-end"
        >
          {isMultiScope ? (
            <AccessScopeMenu
              personName={person.fullName}
              scopes={scopes}
              draft={draft}
              noun={noun}
              disabled={pending}
              triggerProps={{ [AUTOFOCUS_ATTR]: '' }}
              onToggleScope={(scopeId, checked) =>
                onDraftChange(toggleScope(draft, scopeId, checked, loaded, flagKeys))
              }
              onSetAll={(checked) =>
                onDraftChange(
                  setAllScopes(
                    draft,
                    scopes.map((scope) => scope.id),
                    checked,
                    loaded,
                    flagKeys
                  )
                )
              }
            />
          ) : null}
          {showSave ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onCancel}
                disabled={pending}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                {...(isMultiScope ? {} : { [AUTOFOCUS_ATTR]: '' })}
                onClick={onSave}
                disabled={pending || blockReason !== null}
                aria-describedby={blockReason ? reasonId : undefined}
              >
                {pending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden /> : null}
                {saveLabel}
              </Button>
            </>
          ) : null}
          {!isNew ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild disabled={pending}>
                <RowActionsTrigger label={`Actions for ${person.fullName}`} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem className="text-destructive" onSelect={onRemoveAll}>
                  {isMultiScope ? 'Remove all access' : 'Remove access'}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>

      {isMultiScope && flags.length > 0 ? (
        <AccessScopeFlags
          idPrefix={`access-row-${person.userId}`}
          scopes={scopes}
          draft={draft}
          flags={flags}
          legacyEmptyScopeIds={legacyEmptyScopes(loaded, draft, flagKeys)}
          disabled={pending}
          onFlagChange={(scopeId, flagKey, value) =>
            onDraftChange(setScopeFlag(draft, scopeId, flagKey, value))
          }
        />
      ) : null}

      {showSave && blockReason ? (
        <p id={reasonId} className="text-xs text-muted-foreground">
          {blockReason}
        </p>
      ) : null}
      {status.error ? (
        <p className="text-xs text-destructive" role="alert">
          {status.error}
        </p>
      ) : null}
    </li>
  );
}
