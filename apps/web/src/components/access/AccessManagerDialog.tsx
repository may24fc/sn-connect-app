'use client';

import { ConfirmActionDialog } from '@/components/ConfirmActionDialog';
import {
  AccessPersonRow,
  type AccessRowPerson,
  type AccessRowStatus,
} from '@/components/access/AccessPersonRow';
import {
  AccessConflictError,
  type AccessDraft,
  type AccessFlagDefinition,
  type AccessGrantInput,
  type AccessNoun,
  type AccessScope,
  EMPTY_ACCESS_VERSION,
  SINGLE_SCOPE_ID,
  inlineSubject,
  isDraftDirty,
  matchesPersonFilter,
  orderedScopeIds,
  saveBlockReason,
  toEffectiveDraft,
} from '@/components/access/access-manager-model';
import { FilterSearchInput } from '@/components/data-display/FilterControls';
import { PersonSearchSelect } from '@/components/people/PersonSearchSelect';
import type { DirectoryEntry, DirectoryFilters } from '@/hooks/useDirectory';
import { getErrorMessage } from '@/lib/api-error';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Label,
  Skeleton,
  useToast,
} from '@hr-portal/ui';
import { AlertCircle, Loader2, ShieldCheck } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';

export interface AccessManagerPerson extends AccessRowPerson {
  departmentName?: string | null;
  /** The server's version token for this person's grants (see the feature's set RPC). */
  version: string | null;
  grants: AccessGrantInput[];
}

export interface AccessManagerData {
  /** Multi-scope features list their active scopes; single-scope features leave this out. */
  scopes?: AccessScope[];
  people: AccessManagerPerson[];
  /** True when the server left people out because too many hold access. */
  truncated?: boolean;
}

export interface AccessGrantsState {
  data: AccessManagerData | undefined;
  isLoading: boolean;
  error: unknown;
  /** Refetches the grants; resolves true only when fresh data was loaded. */
  reload: () => Promise<boolean>;
}

export interface AccessSaveInput {
  userId: string;
  /** The version the admin started editing from; the server refuses a stale one with 409. */
  expectedVersion: string;
  /** The person's full new set. Empty removes all access. */
  draft: AccessDraft;
  /** The draft's scope ids, in scope-list order. */
  scopeIds: string[];
  isNewPerson: boolean;
}

/**
 * A feature's configuration of the shared access manager. `useGrants` and
 * `useSave` are hooks: the adapter must be a module-level constant so the hook
 * order never changes. `useSave` must be server-confirmed: its promise settles
 * only after the grants query has refetched. It rejects with `AccessConflictError`
 * on a 409 (saying whether the refetch succeeded), otherwise with an `ApiError`.
 */
export interface AccessManagerAdapter {
  title: string;
  description: string;
  /** Toast subject, e.g. "Ad spend access". */
  subject: string;
  /** The subject mid-sentence; defaults to the lowercased subject. Set it for acronyms ("ATS access"). */
  inlineSubject?: string;
  /** Multi-scope noun, e.g. platform / platforms. */
  noun: AccessNoun;
  flags?: AccessFlagDefinition[];
  eligibility: {
    roles: string[];
    filters?: Pick<DirectoryFilters, 'status' | 'department' | 'departments'>;
    /** A rule the directory API cannot filter on; see `PersonSearchSelect`'s `accept`. */
    accept?: (entry: DirectoryEntry) => boolean;
  };
  useGrants: (enabled: boolean) => AccessGrantsState;
  useSave: () => (input: AccessSaveInput) => Promise<void>;
}

interface AccessManagerDialogProps {
  adapter: AccessManagerAdapter;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** An edit in progress, pinned to the server state it started from. */
interface RowEdit {
  draft: AccessDraft;
  baseVersion: string;
  baseLoaded: AccessDraft;
}

/**
 * The remove prompt pins the person and the version shown when it opened, so a
 * refresh while it is open cannot make it remove access the admin has not seen.
 */
type ConfirmState =
  | { kind: 'remove'; person: AccessRowPerson; version: string }
  | { kind: 'discard' }
  | null;

/** A refused save, shown at dialog level so it survives the row reloading or leaving. */
interface ConflictNotice {
  userId: string;
  name: string;
  refreshed: boolean;
  reloading: boolean;
}

const NO_FLAGS: AccessFlagDefinition[] = [];

function conflictMessage(conflict: ConflictNotice): string {
  return conflict.refreshed
    ? `Someone else changed ${conflict.name}'s access. Review it and save again.`
    : `Someone else changed ${conflict.name}'s access, and the latest access could not be loaded. Reload it, then review and save again.`;
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

export function AccessManagerDialog({
  adapter,
  open,
  onOpenChange,
}: AccessManagerDialogProps): ReactNode {
  const { addToast } = useToast();
  const grants = adapter.useGrants(open);
  const save = adapter.useSave();

  const [filter, setFilter] = useState('');
  const [newPeople, setNewPeople] = useState<AccessRowPerson[]>([]);
  const [edits, setEdits] = useState<Record<string, RowEdit>>({});
  const [statuses, setStatuses] = useState<Record<string, AccessRowStatus>>({});
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [conflict, setConflict] = useState<ConflictNotice | null>(null);
  /** The draft row whose first control takes focus once it renders (after "Add person"). */
  const [focusUserId, setFocusUserId] = useState<string | null>(null);
  /** Set when a close was refused because a write is in flight; cleared once none is. */
  const [closeRefused, setCloseRefused] = useState(false);

  const subjectInSentence = inlineSubject(adapter.subject, adapter.inlineSubject);
  const flags = adapter.flags ?? NO_FLAGS;
  const flagKeys = useMemo(() => flags.map((flag) => flag.key), [flags]);
  const scopes = grants.data?.scopes;
  const isMultiScope = scopes !== undefined;
  const scopeList = useMemo<AccessScope[]>(
    () => scopes ?? [{ id: SINGLE_SCOPE_ID, label: adapter.subject }],
    [scopes, adapter.subject]
  );
  const scopeIds = useMemo(() => scopeList.map((scope) => scope.id), [scopeList]);

  const people = grants.data?.people ?? [];
  const peopleById = useMemo(
    () => new Map((grants.data?.people ?? []).map((person) => [person.userId, person])),
    [grants.data?.people]
  );
  // A draft person who now appears in the list (another admin added them) is shown as listed.
  const drafts = newPeople.filter((person) => !peopleById.has(person.userId));

  const loadedFor = (userId: string): AccessDraft => {
    const person = peopleById.get(userId);
    return person ? toEffectiveDraft(person.grants, scopeIds, flagKeys) : {};
  };
  const initialDraftForNew = (): AccessDraft => (isMultiScope ? {} : { [SINGLE_SCOPE_ID]: {} });

  const rowState = (userId: string, isNew: boolean) => {
    const edit = edits[userId];
    const loaded = edit?.baseLoaded ?? (isNew ? {} : loadedFor(userId));
    const draft = edit?.draft ?? (isNew ? initialDraftForNew() : loaded);
    const version = edit?.baseVersion ?? peopleById.get(userId)?.version ?? EMPTY_ACCESS_VERSION;
    const dirty = isNew || isDraftDirty(loaded, draft, flagKeys);
    return { loaded, draft, version, dirty };
  };

  const hasUnsavedChanges =
    drafts.length > 0 ||
    Object.keys(edits).some((userId) => {
      const edit = edits[userId];
      return edit !== undefined && isDraftDirty(edit.baseLoaded, edit.draft, flagKeys);
    });

  // A write that is in flight still commits if the dialog goes away, and a reopened dialog would
  // show that person as not pending, so a second request could be sent. Refuse to close instead.
  const hasPendingWrite = Object.values(statuses).some((status) => status.pending);

  useEffect(() => {
    if (!hasPendingWrite) setCloseRefused(false);
  }, [hasPendingWrite]);

  const resetState = () => {
    setFilter('');
    setNewPeople([]);
    setEdits({});
    setStatuses({});
    setConfirm(null);
    setConflict(null);
    setFocusUserId(null);
    setCloseRefused(false);
  };

  const handleOpenChange = (next: boolean) => {
    if (next) {
      onOpenChange(true);
      return;
    }
    if (hasPendingWrite) {
      setCloseRefused(true);
      return;
    }
    if (hasUnsavedChanges) {
      setConfirm({ kind: 'discard' });
      return;
    }
    resetState();
    onOpenChange(false);
  };

  const updateDraft = (userId: string, isNew: boolean, draft: AccessDraft) => {
    setEdits((current) => {
      const existing = current[userId];
      const person = peopleById.get(userId);
      const base: Omit<RowEdit, 'draft'> = existing ?? {
        baseVersion: isNew ? EMPTY_ACCESS_VERSION : (person?.version ?? EMPTY_ACCESS_VERSION),
        baseLoaded: isNew ? {} : loadedFor(userId),
      };
      return { ...current, [userId]: { ...base, draft } };
    });
    setStatuses((current) => withoutKey(current, userId));
    setConflict((current) => (current?.userId === userId ? null : current));
  };

  const cancelRow = (userId: string) => {
    setEdits((current) => withoutKey(current, userId));
    setNewPeople((current) => current.filter((person) => person.userId !== userId));
    setStatuses((current) => withoutKey(current, userId));
  };

  const saveRow = async (
    person: AccessRowPerson,
    isNew: boolean,
    override?: { draft: AccessDraft; version: string }
  ) => {
    const state = rowState(person.userId, isNew);
    const draft = override?.draft ?? state.draft;
    const removing = Object.keys(draft).length === 0;
    setStatuses((current) => ({ ...current, [person.userId]: { pending: true } }));
    setConflict((current) => (current?.userId === person.userId ? null : current));
    try {
      await save({
        userId: person.userId,
        expectedVersion: override?.version ?? state.version,
        draft,
        scopeIds: orderedScopeIds(draft, scopeList),
        isNewPerson: isNew,
      });
      cancelRow(person.userId);
      addToast(
        removing
          ? {
              variant: 'default',
              title: `${adapter.subject} removed`,
              description: `${person.fullName} no longer has ${subjectInSentence}.`,
            }
          : {
              variant: 'success',
              title: `${adapter.subject} saved`,
              description: `${person.fullName}'s access was updated.`,
            }
      );
    } catch (error) {
      if (error instanceof AccessConflictError) {
        // Nothing was written. Drop the edit (it was based on an old version) and say so
        // above the list; the row itself may move or disappear once the list reloads.
        setEdits((current) => withoutKey(current, person.userId));
        setNewPeople((current) => current.filter((entry) => entry.userId !== person.userId));
        setStatuses((current) => withoutKey(current, person.userId));
        setConflict({
          userId: person.userId,
          name: person.fullName,
          refreshed: error.refreshed,
          reloading: false,
        });
        return;
      }
      const message = getErrorMessage(error, 'Please try again.');
      setStatuses((current) => ({ ...current, [person.userId]: { error: message } }));
      addToast({
        variant: 'error',
        title: `Failed to update ${subjectInSentence}`,
        description: message,
      });
    }
  };

  const openRemoveConfirm = (person: AccessRowPerson) => {
    setConfirm({ kind: 'remove', person, version: rowState(person.userId, false).version });
  };

  const reloadAfterConflict = async () => {
    setConflict((current) => (current ? { ...current, reloading: true } : current));
    const refreshed = await grants.reload();
    setConflict((current) =>
      current
        ? { ...current, reloading: false, refreshed: current.refreshed || refreshed }
        : current
    );
  };

  const requestSave = (person: AccessRowPerson, isNew: boolean) => {
    const { draft } = rowState(person.userId, isNew);
    if (!isNew && Object.keys(draft).length === 0) {
      openRemoveConfirm(person);
      return;
    }
    void saveRow(person, isNew);
  };

  const addPerson = (entry: DirectoryEntry) => {
    if (peopleById.has(entry.user_id)) return;
    setNewPeople((current) => [
      {
        userId: entry.user_id,
        fullName: entry.full_name || entry.email || 'Unknown user',
        email: entry.email ?? null,
        avatarUrl: entry.avatar_url,
        role: entry.role,
        position: entry.position ?? null,
      },
      ...current.filter((person) => person.userId !== entry.user_id),
    ]);
    setFocusUserId(entry.user_id);
  };

  const excludeUserIds = useMemo(
    () => [...people.map((person) => person.userId), ...newPeople.map((person) => person.userId)],
    [people, newPeople]
  );
  const visiblePeople = people.filter((person) => matchesPersonFilter(person, filter));
  const confirmPerson = confirm?.kind === 'remove' ? confirm.person : undefined;

  const renderRow = (person: AccessRowPerson, isNew: boolean) => {
    const state = rowState(person.userId, isNew);
    return (
      <AccessPersonRow
        key={person.userId}
        person={person}
        isNew={isNew}
        isDirty={state.dirty}
        scopes={isMultiScope ? scopeList : undefined}
        noun={adapter.noun}
        flags={flags}
        loaded={state.loaded}
        draft={state.draft}
        blockReason={saveBlockReason({
          loaded: state.loaded,
          draft: state.draft,
          flagKeys,
          scopes: scopeList,
          noun: adapter.noun,
          isNewPerson: isNew,
        })}
        status={statuses[person.userId] ?? {}}
        onDraftChange={(draft) => updateDraft(person.userId, isNew, draft)}
        onSave={() => requestSave(person, isNew)}
        onCancel={() => cancelRow(person.userId)}
        onRemoveAll={() => openRemoveConfirm(person)}
        autoFocusControl={focusUserId === person.userId}
        onAutoFocused={() => setFocusUserId(null)}
      />
    );
  };

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="max-h-[85vh] max-w-3xl overflow-hidden">
          <DialogHeader>
            <DialogTitle>{adapter.title}</DialogTitle>
            <DialogDescription>{adapter.description}</DialogDescription>
          </DialogHeader>

          <div className="max-h-[calc(85vh-7rem)] space-y-5 overflow-y-auto pr-1">
            {closeRefused && hasPendingWrite ? (
              <output className="block rounded-lg border border-border bg-muted/50 px-4 py-3 text-sm text-muted-foreground">
                Saving access. You can close this once it has finished.
              </output>
            ) : null}
            {conflict ? (
              <div className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                <output className="block">{conflictMessage(conflict)}</output>
                {conflict.refreshed ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    disabled={conflict.reloading}
                    onClick={() => void reloadAfterConflict()}
                  >
                    {conflict.reloading ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden />
                    ) : null}
                    Reload
                  </Button>
                )}
              </div>
            ) : null}
            <section className="space-y-2">
              <Label htmlFor="access-manager-add-person">Add person</Label>
              <PersonSearchSelect
                id="access-manager-add-person"
                value={null}
                onChange={() => undefined}
                onSelectEntry={addPerson}
                excludeUserIds={excludeUserIds}
                roles={adapter.eligibility.roles}
                filters={adapter.eligibility.filters}
                accept={adapter.eligibility.accept}
                emptyLabel="Search for someone to give access"
                disabled={grants.isLoading || Boolean(grants.error)}
              />
            </section>

            <section className="space-y-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">People with access</h3>
                  <Badge variant="outline">{people.length}</Badge>
                </div>
                <FilterSearchInput
                  value={filter}
                  onChange={setFilter}
                  placeholder="Filter people"
                />
              </div>

              {grants.data?.truncated ? (
                <output className="block rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                  More people have access than this list can show. Only the first {people.length}{' '}
                  are listed.
                </output>
              ) : null}

              {grants.isLoading ? (
                <div className="space-y-2">
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-16 w-full" />
                </div>
              ) : grants.error ? (
                <div
                  className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
                  role="alert"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden />
                  {getErrorMessage(grants.error, 'Failed to load access.')}
                </div>
              ) : drafts.length === 0 && visiblePeople.length === 0 ? (
                <EmptyState
                  icon={ShieldCheck}
                  size="sm"
                  title={people.length === 0 ? 'No one has access yet' : 'No matching people'}
                  description={
                    people.length === 0
                      ? 'Add a person above to give them access.'
                      : 'Try a different name, email or position.'
                  }
                />
              ) : (
                <ul className="space-y-2">
                  {drafts.map((person) => renderRow(person, true))}
                  {visiblePeople.map((person) => renderRow(person, false))}
                </ul>
              )}
            </section>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmActionDialog
        open={confirm?.kind === 'remove'}
        onOpenChange={(next) => {
          if (!next) setConfirm(null);
        }}
        title="Remove access?"
        description={`${confirmPerson?.fullName ?? 'This person'} will lose all ${subjectInSentence}. You can grant it again later.`}
        confirmLabel="Remove access"
        onConfirm={() => {
          const pinned = confirm?.kind === 'remove' ? confirm : null;
          setConfirm(null);
          if (pinned) void saveRow(pinned.person, false, { draft: {}, version: pinned.version });
        }}
      />

      <ConfirmActionDialog
        open={confirm?.kind === 'discard'}
        onOpenChange={(next) => {
          if (!next) setConfirm(null);
        }}
        title="Discard unsaved changes?"
        description="Access changes you have not saved will be lost."
        confirmLabel="Discard"
        onConfirm={() => {
          if (hasPendingWrite) {
            setConfirm(null);
            setCloseRefused(true);
            return;
          }
          resetState();
          onOpenChange(false);
        }}
      />
    </>
  );
}
