'use client';

import { invalidateAndWait, requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import type { UhpClientContact } from '@/lib/uhp';
import { type QueryClient, hashKey, useMutation, useQueryClient } from '@tanstack/react-query';

// The Outreach Tracker client list lives in the query cache: one entry per
// filter set under `queryKeys.uhp.clientsAll()`. Create, row edit and delete
// are coordinated optimistic mutations (docs/apps/web/architecture/optimistic-ui.md).

export type Client = {
  id: string;
  name: string;
  client_type: string | null;
  status: string;
  interest_state: string;
  replied: boolean;
  called: boolean;
  we_form: boolean;
  we_call: boolean;
  lead_owner: string | null;
  source_name: string | null;
  source_url: string | null;
  email: string | null;
  phone: string | null;
  migration_review_required: boolean;
  updated_at: string;
};

export type ClientRowChanges = Partial<
  Pick<Client, 'replied' | 'called' | 'we_form' | 'we_call' | 'interest_state'>
>;

export type OutreachResultCounts = { replied: number; declined: number; weForm: number };

/** One client-list response: the rows plus the filter counts and source options it carries. */
export type ClientsPage = {
  clients: Array<Client>;
  filterCounts: OutreachResultCounts;
  sources: Array<string> | null;
};

export type CreateClientPayload = {
  name: string;
  clientType: string;
  status: 'Prospect';
  leadOwner?: string | undefined;
  sourceName?: string | undefined;
  sourceUrl?: string | undefined;
  email?: string | undefined;
  phone?: string | undefined;
  logInitialOutreach: boolean;
  outreachChannel?: string | undefined;
  allowDuplicate?: boolean;
};

export const emptyOutreachResultCounts: OutreachResultCounts = {
  replied: 0,
  declined: 0,
  weForm: 0,
};

/** Every cached client list, whatever its filters. */
export const CLIENTS_FAMILY = queryKeys.uhp.clientsAll();
export const CLIENT_LIST_AFFECTS = [CLIENTS_FAMILY];
/** Row edits also reconcile the client detail cache, which holds the same fields. */
const CLIENT_ROW_AFFECTS = [CLIENTS_FAMILY, queryKeys.uhp.clientDetails()];

export function getClientRowRollback(client: Client, changes: ClientRowChanges): Partial<Client> {
  const rollback: Partial<Client> = {};
  if (changes.replied !== undefined) rollback.replied = client.replied;
  if (changes.called !== undefined) rollback.called = client.called;
  if (changes.we_form !== undefined) rollback.we_form = client.we_form;
  if (changes.we_call !== undefined) rollback.we_call = client.we_call;
  if (changes.interest_state !== undefined) rollback.interest_state = client.interest_state;
  return rollback;
}

const OPTIMISTIC_CLIENT_PREFIX = 'optimistic-client-';

export function newOptimisticClientId(): string {
  return `${OPTIMISTIC_CLIENT_PREFIX}${crypto.randomUUID()}`;
}

/** A row still waiting for its create to return a server id; it cannot be opened or edited. */
export function isOptimisticClientId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_CLIENT_PREFIX);
}

function isServerClient(value: unknown): value is Client {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.name === 'string';
}

function updateClientLists(
  queryClient: QueryClient,
  update: (clients: Array<Client>) => Array<Client>
) {
  queryClient.setQueriesData<ClientsPage>({ queryKey: CLIENTS_FAMILY }, (page) =>
    page ? { ...page, clients: update(page.clients) } : page
  );
}

function patchClientRow(queryClient: QueryClient, clientId: string, values: Partial<Client>) {
  updateClientLists(queryClient, (clients) =>
    clients.map((row) => (row.id === clientId ? { ...row, ...values } : row))
  );
}

function removeClientRow(queryClient: QueryClient, clientId: string) {
  updateClientLists(queryClient, (clients) => clients.filter((row) => row.id !== clientId));
}

export async function fetchClients(filters: Record<string, string>): Promise<ClientsPage> {
  const response = await fetch(`/api/uhp/clients?${new URLSearchParams(filters).toString()}`, {
    cache: 'no-store',
  });
  const payload = (await response.json()) as {
    data?: Array<Client>;
    filterCounts?: OutreachResultCounts;
    sources?: unknown;
    error?: string;
  };
  if (!response.ok) throw new Error(payload.error ?? 'Failed to load outreach tracker');
  return {
    clients: payload.data ?? [],
    filterCounts: payload.filterCounts ?? emptyOutreachResultCounts,
    sources: Array.isArray(payload.sources)
      ? payload.sources.filter((source): source is string => typeof source === 'string')
      : null,
  };
}

/**
 * Reloads the client lists and reports whether `listKey` (the list on screen)
 * finished a successful fetch after this call began. A reload that was deferred
 * behind a pending edit, cancelled by one (a row edit cancels list loads, and a
 * cancel reverts the query), or that failed reports false, so the contact import
 * keeps its refresh owed. Only a fetched result counts: an optimistic write
 * (`setQueryData`, dispatched as a manual success) also bumps `dataUpdatedAt`
 * and `dataUpdateCount`, so neither can tell a reload from a local patch.
 */
export async function refreshClientList(
  queryClient: QueryClient,
  listKey: ReturnType<typeof queryKeys.uhp.clients>
): Promise<boolean> {
  const listHash = hashKey(listKey);
  let fetched = false;
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === 'updated' &&
      event.query.queryHash === listHash &&
      event.action.type === 'success' &&
      !event.action.manual
    ) {
      fetched = true;
    }
  });
  try {
    await invalidateAndWait(queryClient, CLIENT_LIST_AFFECTS);
  } finally {
    unsubscribe();
  }
  return fetched && queryClient.getQueryState(listKey)?.status === 'success';
}

export type CreateClientResult =
  | { kind: 'created'; client: Client | null }
  | { kind: 'duplicate'; matches: Array<UhpClientContact> };

export type CreateClientVariables = {
  payload: CreateClientPayload;
  optimisticClient: Client;
  listKey: ReturnType<typeof queryKeys.uhp.clients>;
};

export function useCreateUhpClient() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: CLIENT_LIST_AFFECTS },
    mutationFn: async ({ payload }: CreateClientVariables): Promise<CreateClientResult> => {
      const response = await fetch('/api/uhp/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = (await response.json()) as {
        data?: unknown;
        duplicates?: unknown;
        error?: string;
      };
      if (response.status === 409 && Array.isArray(result.duplicates)) {
        return { kind: 'duplicate', matches: result.duplicates as Array<UhpClientContact> };
      }
      if (!response.ok) throw new Error(result.error ?? 'Failed to create client');
      return { kind: 'created', client: isServerClient(result.data) ? result.data : null };
    },
    onMutate: async ({ optimisticClient, listKey }) => {
      await queryClient.cancelQueries({ queryKey: CLIENTS_FAMILY });
      queryClient.setQueryData<ClientsPage>(listKey, (page) =>
        page ? { ...page, clients: [optimisticClient, ...page.clients] } : page
      );
    },
    // A duplicate warning or a failed create removes only this create's temporary row; a
    // created client replaces it with the server row, so it has a real id at once.
    onSuccess: (result, { optimisticClient }) => {
      if (result.kind === 'duplicate') {
        removeClientRow(queryClient, optimisticClient.id);
        return;
      }
      const created = result.client;
      if (!created) return;
      updateClientLists(queryClient, (clients) =>
        clients.map((row) => (row.id === optimisticClient.id ? { ...row, ...created } : row))
      );
    },
    onError: (_error, { optimisticClient }) => removeClientRow(queryClient, optimisticClient.id),
    onSettled: () => requestInvalidate(queryClient, CLIENT_LIST_AFFECTS),
  });
}

export type UpdateClientRowVariables = {
  client: Client;
  changes: ClientRowChanges;
  body: Record<string, unknown>;
};

/**
 * Optimistic single-field row edit. While it is pending the row is patched in
 * place in every cached list, so the visible order stays put while the user
 * clicks. Once every overlapping edit has settled, the whole client-list family
 * is refetched: a filtered list may no longer contain the row, its counts
 * change, and a list that loaded mid-edit read pre-edit server state.
 */
export function useUpdateUhpClientRow() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: CLIENT_ROW_AFFECTS },
    mutationFn: async ({ client, body }: UpdateClientRowVariables) => {
      const response = await fetch(`/api/uhp/clients/${client.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const result = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(result.error ?? 'Failed to update client');
      }
    },
    onMutate: async ({ client, changes }) => {
      await queryClient.cancelQueries({ queryKey: CLIENTS_FAMILY });
      patchClientRow(queryClient, client.id, changes);
    },
    onError: (_error, { client, changes }) => {
      // The pre-edit values may predate another pending edit; then the list is refetched.
      rollbackOrRefetch(queryClient, CLIENT_LIST_AFFECTS, () =>
        patchClientRow(queryClient, client.id, getClientRowRollback(client, changes))
      );
    },
    // Deferred by the coordinator until no overlapping edit is pending.
    onSettled: (_data, _error, { client }) =>
      requestInvalidate(queryClient, [CLIENTS_FAMILY, queryKeys.uhp.client(client.id)]),
  });
}

export function useDeleteUhpClient() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { affects: CLIENT_LIST_AFFECTS },
    mutationFn: async (clientId: string) => {
      const response = await fetch(`/api/uhp/clients/${clientId}`, { method: 'DELETE' });
      const result = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Failed to delete client');
    },
    onMutate: async (clientId) => {
      await queryClient.cancelQueries({ queryKey: CLIENTS_FAMILY });
      const previous = queryClient.getQueriesData<ClientsPage>({ queryKey: CLIENTS_FAMILY });
      removeClientRow(queryClient, clientId);
      return { previous };
    },
    onError: (_error, _clientId, context) => {
      rollbackOrRefetch(queryClient, CLIENT_LIST_AFFECTS, () => {
        for (const [key, page] of context?.previous ?? []) queryClient.setQueryData(key, page);
      });
    },
    onSettled: () => requestInvalidate(queryClient, CLIENT_LIST_AFFECTS),
  });
}
