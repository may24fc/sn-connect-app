/**
 * Pure state rules for the shared access manager. A row's state is a map from
 * scope id to that scope's permission flags. These functions decide what the
 * row shows, whether it is dirty, what a save would change and whether it may
 * be saved, so the rules that prevent accidental widening or narrowing of
 * access are unit tested apart from the UI.
 */

/** Flag values for one scope, keyed by the adapter's flag keys. Empty for flagless features. */
export type AccessFlags = Readonly<Record<string, boolean>>;

/** One row's scopes and their flags. Key order is irrelevant; display follows the scope list. */
export type AccessDraft = Readonly<Record<string, AccessFlags>>;

export interface AccessScope {
  id: string;
  label: string;
}

export interface AccessFlagDefinition {
  key: string;
  label: string;
}

export interface AccessNoun {
  singular: string;
  plural: string;
}

export interface AccessGrantInput {
  scopeId: string;
  flags?: Readonly<Record<string, boolean>>;
}

/** md5('') — the version of a person who holds no grants in the domain. */
export const EMPTY_ACCESS_VERSION = 'd41d8cd98f00b204e9800998ecf8427e';

/** The scope id used by single-scope features, whose "set" is one implicit scope. */
export const SINGLE_SCOPE_ID = 'access';

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * The effective state of loaded grants: only active scopes, flags OR'd across
 * duplicate entries (what the RLS `EXISTS` checks enforce). Grants on inactive
 * scopes are left out, so they are never shown, sent or touched.
 */
export function toEffectiveDraft(
  grants: ReadonlyArray<AccessGrantInput>,
  activeScopeIds: ReadonlyArray<string>,
  flagKeys: ReadonlyArray<string>
): AccessDraft {
  const active = new Set(activeScopeIds);
  const draft: Record<string, Record<string, boolean>> = {};
  for (const grant of grants) {
    if (!active.has(grant.scopeId)) continue;
    const current = draft[grant.scopeId] ?? {};
    const next: Record<string, boolean> = {};
    for (const key of flagKeys) {
      next[key] = Boolean(current[key]) || Boolean(grant.flags?.[key]);
    }
    draft[grant.scopeId] = next;
  }
  return draft;
}

/** Every flag on: what ticking a scope that was not loaded grants (today's grant behaviour). */
export function defaultFlags(flagKeys: ReadonlyArray<string>): AccessFlags {
  return Object.fromEntries(flagKeys.map((key) => [key, true]));
}

/**
 * Ticks or unticks one scope. Re-ticking a scope that was loaded restores its
 * loaded flags, so untick-then-retick never changes stored permissions; a scope
 * that was not loaded starts with every flag on.
 */
export function toggleScope(
  draft: AccessDraft,
  scopeId: string,
  checked: boolean,
  loaded: AccessDraft,
  flagKeys: ReadonlyArray<string>
): AccessDraft {
  if (!checked) {
    if (!hasOwn(draft, scopeId)) return draft;
    const { [scopeId]: _removed, ...rest } = draft;
    return rest;
  }
  if (hasOwn(draft, scopeId)) return draft;
  const restored = loaded[scopeId] ?? defaultFlags(flagKeys);
  return { ...draft, [scopeId]: restored };
}

/** "Select all": ticks every scope (keeping existing flags), or clears them all. */
export function setAllScopes(
  draft: AccessDraft,
  scopeIds: ReadonlyArray<string>,
  checked: boolean,
  loaded: AccessDraft,
  flagKeys: ReadonlyArray<string>
): AccessDraft {
  if (!checked) return {};
  let next = draft;
  for (const scopeId of scopeIds) {
    next = toggleScope(next, scopeId, true, loaded, flagKeys);
  }
  return next;
}

export function setScopeFlag(
  draft: AccessDraft,
  scopeId: string,
  flagKey: string,
  value: boolean
): AccessDraft {
  const current = draft[scopeId];
  if (!current || current[flagKey] === value) return draft;
  return { ...draft, [scopeId]: { ...current, [flagKey]: value } };
}

/** Checked state of the "Select all" item. */
export function selectAllState(
  draft: AccessDraft,
  scopeIds: ReadonlyArray<string>
): boolean | 'indeterminate' {
  const ticked = scopeIds.filter((scopeId) => hasOwn(draft, scopeId)).length;
  if (ticked === 0) return false;
  if (ticked === scopeIds.length) return true;
  return 'indeterminate';
}

function sameFlags(a: AccessFlags, b: AccessFlags, flagKeys: ReadonlyArray<string>): boolean {
  return flagKeys.every((key) => Boolean(a[key]) === Boolean(b[key]));
}

export interface AccessDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export function diffAccess(
  loaded: AccessDraft,
  draft: AccessDraft,
  flagKeys: ReadonlyArray<string>
): AccessDiff {
  const added = Object.keys(draft).filter((scopeId) => !hasOwn(loaded, scopeId));
  const removed = Object.keys(loaded).filter((scopeId) => !hasOwn(draft, scopeId));
  const changed = Object.keys(draft).filter((scopeId) => {
    const before = loaded[scopeId];
    const after = draft[scopeId];
    return before !== undefined && after !== undefined && !sameFlags(before, after, flagKeys);
  });
  return { added, removed, changed };
}

export function isDraftDirty(
  loaded: AccessDraft,
  draft: AccessDraft,
  flagKeys: ReadonlyArray<string>
): boolean {
  const diff = diffAccess(loaded, draft, flagKeys);
  return diff.added.length > 0 || diff.removed.length > 0 || diff.changed.length > 0;
}

function allFlagsOff(flags: AccessFlags, flagKeys: ReadonlyArray<string>): boolean {
  return flagKeys.length > 0 && flagKeys.every((key) => !flags[key]);
}

/**
 * Scopes that were loaded with every flag off and are unchanged. They grant
 * nothing in the RLS policies, are shown with a "No permissions" note, and save
 * back unchanged.
 */
export function legacyEmptyScopes(
  loaded: AccessDraft,
  draft: AccessDraft,
  flagKeys: ReadonlyArray<string>
): string[] {
  return Object.keys(draft).filter((scopeId) => {
    const before = loaded[scopeId];
    const after = draft[scopeId];
    return (
      before !== undefined &&
      after !== undefined &&
      allFlagsOff(after, flagKeys) &&
      sameFlags(before, after, flagKeys)
    );
  });
}

/**
 * Why the row cannot be saved, or null. Only new or edited scopes must carry a
 * permission; an untouched legacy both-off scope saves unchanged. An empty set is
 * valid for an existing person (it removes access, behind a confirmation) but
 * not for a new one.
 */
export function saveBlockReason(input: {
  loaded: AccessDraft;
  draft: AccessDraft;
  flagKeys: ReadonlyArray<string>;
  scopes: ReadonlyArray<AccessScope>;
  noun: AccessNoun;
  isNewPerson: boolean;
}): string | null {
  const { loaded, draft, flagKeys, scopes, noun, isNewPerson } = input;
  if (isNewPerson && Object.keys(draft).length === 0) {
    return `Pick at least one ${noun.singular}`;
  }
  for (const scope of scopes) {
    const after = draft[scope.id];
    if (!after || !allFlagsOff(after, flagKeys)) continue;
    const before = loaded[scope.id];
    if (before && sameFlags(before, after, flagKeys)) continue;
    return `Turn on at least one permission for ${scope.label}, or untick it`;
  }
  return null;
}

/** Scope ids of the draft in the order of the scope list (the order the UI and payload use). */
export function orderedScopeIds(draft: AccessDraft, scopes: ReadonlyArray<AccessScope>): string[] {
  return scopes.filter((scope) => hasOwn(draft, scope.id)).map((scope) => scope.id);
}

/**
 * The subject as it reads mid-sentence ("Alex no longer has ad spend access").
 * Lowercasing the title-style subject is right for "Ad spend access" but breaks
 * acronyms and proper nouns ("ATS access"), so those features pass their own wording.
 */
export function inlineSubject(subject: string, override?: string): string {
  return override ?? subject.toLowerCase();
}

/** Trigger text: the names when two or fewer are ticked, otherwise "3 of 5 platforms". */
export function scopeSummary(
  draft: AccessDraft,
  scopes: ReadonlyArray<AccessScope>,
  noun: AccessNoun
): string {
  const ticked = scopes.filter((scope) => hasOwn(draft, scope.id));
  if (ticked.length === 0) return `No ${noun.plural}`;
  if (ticked.length <= 2) return ticked.map((scope) => scope.label).join(', ');
  return `${ticked.length} of ${scopes.length} ${noun.plural}`;
}

export interface AccessPersonSummary {
  fullName: string;
  email: string | null;
  position: string | null;
  departmentName?: string | null;
}

/** Client-side list filter over name, email, position and department. */
export function matchesPersonFilter(person: AccessPersonSummary, filter: string): boolean {
  const term = filter.trim().toLowerCase();
  if (!term) return true;
  return [person.fullName, person.email, person.position, person.departmentName].some((value) =>
    (value ?? '').toLowerCase().includes(term)
  );
}

/**
 * A save refused because someone else changed the person first (HTTP 409). Nothing
 * was written. `refreshed` says whether the grants list was reloaded successfully
 * afterwards, so the dialog only asks the admin to review "the latest" access when
 * it is actually showing it.
 */
export class AccessConflictError extends Error {
  readonly refreshed: boolean;

  constructor(refreshed: boolean) {
    super("Someone else changed this person's access.");
    this.name = 'AccessConflictError';
    this.refreshed = refreshed;
  }
}
