'use client';

import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import {
  type DirectoryEntry,
  type DirectoryFilters,
  useDirectory,
  useDirectoryAllPages,
} from '@/hooks/useDirectory';
import { Button, Input, PersonMeta, Skeleton, UserAvatar, formatPersonRole } from '@hr-portal/ui';
import { Search, X } from 'lucide-react';
import { type ReactNode, useMemo, useRef, useState } from 'react';

const RESULT_PAGE_SIZE = 25;
/** `accept` searches read every page, so wait for the typing to pause before starting one. */
const ACCEPT_SEARCH_DEBOUNCE_MS = 300;

interface PersonSearchSelectProps {
  /** Used for the search input; pair with a `<Label htmlFor>`. */
  id: string;
  /** Selected user id, or null for nobody. */
  value: string | null;
  onChange: (userId: string | null) => void;
  /** People who must not be offered, e.g. the person being edited. */
  excludeUserIds?: ReadonlyArray<string | null | undefined>;
  /** Directory role filter, e.g. ['employee'] (expands to all non-associate staff). */
  roles?: Array<string>;
  emptyLabel?: string;
  disabled?: boolean;
  /** Extra directory filters for eligibility, e.g. `{ status: 'active' }` or a department. */
  filters?: Pick<DirectoryFilters, 'status' | 'department' | 'departments'> | undefined;
  /** Called with the chosen directory entry, so callers can show the person without a refetch. */
  onSelectEntry?: (entry: DirectoryEntry) => void;
  /**
   * A rule the directory API cannot filter on (for example a substring match on the department
   * name). When set, the picker reads every page of the search and keeps the people it accepts,
   * so nobody eligible is cut off by paging.
   */
  accept?: ((entry: DirectoryEntry) => boolean) | undefined;
}

function PersonRow({ entry }: { entry: DirectoryEntry }): ReactNode {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <UserAvatar name={entry.full_name} avatarUrl={entry.avatar_url} size="xs" />
      <span className="flex min-w-0 flex-col text-left">
        <span className="truncate text-sm">{entry.full_name}</span>
        <PersonMeta parts={[entry.position, entry.department_name, formatPersonRole(entry.role)]} />
      </span>
    </span>
  );
}

interface PickerResultsInput {
  enabled: boolean;
  search: string;
  roles: Array<string> | undefined;
  filters: PersonSearchSelectProps['filters'];
  accept: PersonSearchSelectProps['accept'];
  excludeUserIds: ReadonlyArray<string | null | undefined>;
  selectedUserId: string | null;
}

/**
 * The picker's results. Without `accept` it is one server page; with `accept` it reads every
 * page and filters, so an eligible person on a later page is still offered.
 */
function usePickerResults({
  enabled,
  search,
  roles,
  filters,
  accept,
  excludeUserIds,
  selectedUserId,
}: PickerResultsInput) {
  const debouncedSearch = useDebouncedValue(search, ACCEPT_SEARCH_DEBOUNCE_MS);
  const effectiveSearch = accept ? debouncedSearch : search;
  const searchSettling = Boolean(accept) && search.trim() !== debouncedSearch.trim();
  const searchFilters: DirectoryFilters = {
    ...(effectiveSearch.trim() ? { search: effectiveSearch.trim() } : {}),
    ...(roles?.length ? { roles } : {}),
    ...(filters ?? {}),
    excludeTerminated: true,
  };
  const pagedQuery = useDirectory(
    { ...searchFilters, page: 1, pageSize: RESULT_PAGE_SIZE },
    { enabled: enabled && !accept }
  );
  const allPagesQuery = useDirectoryAllPages(searchFilters, {
    enabled: enabled && Boolean(accept),
  });

  const excluded = useMemo(
    () => new Set(excludeUserIds.filter((userId): userId is string => Boolean(userId))),
    [excludeUserIds]
  );
  const candidates = accept
    ? (allPagesQuery.data?.entries ?? []).filter(accept)
    : (pagedQuery.data?.data ?? []);
  const eligible = candidates.filter(
    (entry) => !excluded.has(entry.user_id) && entry.user_id !== selectedUserId
  );
  return {
    resultsQuery: accept ? allPagesQuery : pagedQuery,
    searchSettling,
    results: accept ? eligible.slice(0, RESULT_PAGE_SIZE) : eligible,
    total: accept ? eligible.length : (pagedQuery.data?.pagination?.total ?? 0),
    truncated: Boolean(accept && allPagesQuery.data?.truncated),
  };
}

/**
 * Inline, searchable picker over the admin directory. Rendered inside dialogs without a popover
 * so it never fights the dialog's focus trap or scroll lock. Admin-only, like the directory API.
 */
export function PersonSearchSelect({
  id,
  value,
  onChange,
  excludeUserIds = [],
  roles,
  emptyLabel = 'Not assigned',
  disabled = false,
  filters,
  onSelectEntry,
  accept,
}: PersonSearchSelectProps): ReactNode {
  const [isSearching, setIsSearching] = useState(false);
  const [search, setSearch] = useState('');
  const toggleRef = useRef<HTMLButtonElement>(null);

  const selectedQuery = useDirectory(
    { userIds: value ? [value] : [], page: 1, pageSize: 1 },
    { enabled: Boolean(value) }
  );
  const selected = value
    ? (selectedQuery.data?.data ?? []).find((entry) => entry.user_id === value)
    : undefined;

  const { resultsQuery, searchSettling, results, total, truncated } = usePickerResults({
    enabled: isSearching,
    search,
    roles,
    filters,
    accept,
    excludeUserIds,
    selectedUserId: value,
  });

  const choose = (userId: string | null, entry?: DirectoryEntry): void => {
    if (entry) onSelectEntry?.(entry);
    onChange(userId);
    setIsSearching(false);
    setSearch('');
    // The focused search input or result is about to unmount: keep keyboard users on
    // the toggle. A caller may move focus on from there (e.g. to a row it just added).
    toggleRef.current?.focus();
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
        {value ? (
          selected ? (
            <PersonRow entry={selected} />
          ) : selectedQuery.isLoading ? (
            <Skeleton className="h-6 w-40" />
          ) : (
            <span className="text-sm text-muted-foreground">Former or unavailable user</span>
          )
        ) : (
          <span className="text-sm text-muted-foreground">{emptyLabel}</span>
        )}
        <div className="flex shrink-0 items-center gap-1">
          {value && !disabled ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => choose(null)}
              aria-label="Clear selection"
            >
              <X className="h-4 w-4" />
            </Button>
          ) : null}
          <Button
            ref={toggleRef}
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            aria-expanded={isSearching}
            aria-controls={`${id}-results`}
            onClick={() => setIsSearching((current) => !current)}
          >
            {isSearching ? 'Close' : value ? 'Change' : 'Choose'}
          </Button>
        </div>
      </div>

      {isSearching ? (
        <div id={`${id}-results`} className="space-y-2 rounded-md border border-border p-2">
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              id={id}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search by name, email, or position"
              className="pl-8"
              autoFocus
              autoComplete="off"
            />
          </div>
          <div className="max-h-56 space-y-1 overflow-y-auto">
            {resultsQuery.isLoading || searchSettling ? (
              <>
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </>
            ) : resultsQuery.error ? (
              <p className="px-2 py-1 text-sm text-destructive">Could not load people.</p>
            ) : results.length === 0 ? (
              <p className="px-2 py-1 text-sm text-muted-foreground">No matching people.</p>
            ) : (
              results.map((entry) => (
                <button
                  key={entry.user_id}
                  type="button"
                  className="flex w-full items-center rounded-md px-2 py-1.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => choose(entry.user_id, entry)}
                >
                  <PersonRow entry={entry} />
                </button>
              ))
            )}
          </div>
          {total > RESULT_PAGE_SIZE ? (
            <p className="px-2 text-xs text-muted-foreground">
              Showing the first {RESULT_PAGE_SIZE} of {total}. Type to narrow the list.
            </p>
          ) : truncated ? (
            <p className="px-2 text-xs text-muted-foreground">
              Some people may not be listed. Type to narrow the list.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
