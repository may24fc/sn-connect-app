'use client';

import { ConfirmActionDialog } from '@/components/ConfirmActionDialog';
import { DateRangeFilter, type DateRangeValue } from '@/components/data-display/DateRangeFilter';
import {
  ClearFiltersButton,
  FILTER_ALL_VALUE,
  FilterSearchInput,
  FilterSelect,
} from '@/components/data-display/FilterControls';
import { MetricsPeriodSelect } from '@/components/data-display/MetricsPeriodSelect';
import { TrackerPagination } from '@/components/data-display/TrackerPagination';
import { usePeriodRequestGuard } from '@/hooks/usePeriodRequestGuard';
import {
  calendarDateRangeBounds,
  calendarPeriodBounds,
  previousCalendarPeriodBounds,
} from '@/lib/metrics-period';
import { invalidateAndWait, requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import {
  UHP_CLIENT_SOURCE_DEFAULTS,
  UHP_CLIENT_STATUS_VALUES,
  UHP_CLIENT_TYPE_VALUES,
  type UhpClientContact,
  isUhpWebLink,
  normalizeUhpLink,
  uhpLinkLabel,
  updateUhpReplyMetrics,
} from '@/lib/uhp';
import {
  extractUhpContact,
  imageFromClipboard,
  uploadUhpScreenshot,
  validateUhpScreenshot,
} from '@/lib/uhp-screenshots';
import {
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox,
  Dialog,
  DialogTrigger,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  tableHeadTextClassName,
  tableHeaderClassName,
  useToast,
} from '@hr-portal/ui';
import {
  type QueryClient,
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { format } from 'date-fns';
import {
  AlertTriangle,
  ExternalLink,
  ImageUp,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  Upload,
} from 'lucide-react';
import dynamic from 'next/dynamic';
import {
  type ClipboardEvent,
  type FormEvent,
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { UhpAccessManagerButton } from './UhpAccessManagerDialog';
import { UhpClientDetailDialog } from './UhpClientDetailDialog';
import { UhpSourceSelect } from './UhpSourceSelect';
import { UhpWorkspaceHeader } from './UhpWorkspaceHeader';

const loadImportDialog = () => import('./UhpContactImportDialog');
// Loaded on demand so the import UI does not grow the tracker's first-load bundle.
const UhpContactImportDialog = dynamic(
  () => loadImportDialog().then((module) => module.UhpContactImportDialog),
  { ssr: false }
);
/** Starts fetching the dialog's chunk on hover or focus, before the click. */
function preloadImportDialog() {
  void loadImportDialog();
}

/**
 * The Import contacts button and its dialog. The Dialog root and trigger stay mounted, so
 * Radix returns focus to the trigger on close; the lazy session content mounts only while
 * open, so every open starts a fresh batch.
 */
function UhpImportContactsButton({
  sourceOptions,
  onImported,
  onOpenClient,
}: {
  sourceOptions: ReadonlyArray<string>;
  onImported: () => Promise<boolean>;
  onOpenClient: (clientId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // The session registers here so Escape, outside clicks and the X can ask before discarding.
  const closeRequestRef = useRef<(() => void) | null>(null);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(true);
        else if (closeRequestRef.current) closeRequestRef.current();
        else setOpen(false);
      }}
    >
      <DialogTrigger asChild>
        <Button
          variant="outline"
          data-testid="uhp-import-open"
          onPointerEnter={preloadImportDialog}
          onFocus={preloadImportDialog}
        >
          <Upload className="mr-2 h-4 w-4" /> Import contacts
        </Button>
      </DialogTrigger>
      {open && (
        <UhpContactImportDialog
          closeRequestRef={closeRequestRef}
          onClose={() => setOpen(false)}
          sourceOptions={sourceOptions}
          onImported={onImported}
          onOpenClient={onOpenClient}
        />
      )}
    </Dialog>
  );
}

type Client = {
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

type ClientRowChanges = Partial<
  Pick<Client, 'replied' | 'called' | 'we_form' | 'we_call' | 'interest_state'>
>;

function getClientRowRollback(client: Client, changes: ClientRowChanges): Partial<Client> {
  const rollback: Partial<Client> = {};
  if (changes.replied !== undefined) rollback.replied = client.replied;
  if (changes.called !== undefined) rollback.called = client.called;
  if (changes.we_form !== undefined) rollback.we_form = client.we_form;
  if (changes.we_call !== undefined) rollback.we_call = client.we_call;
  if (changes.interest_state !== undefined) rollback.interest_state = client.interest_state;
  return rollback;
}

type OutreachResultCounts = { replied: number; declined: number; weForm: number };

/** One client-list response: the rows plus the filter counts and source options it carries. */
type ClientsPage = {
  clients: Array<Client>;
  filterCounts: OutreachResultCounts;
  sources: Array<string> | null;
};

/** Every cached client list, whatever its filters. */
const CLIENTS_FAMILY = queryKeys.uhp.clientsAll();
const CLIENT_LIST_AFFECTS = [CLIENTS_FAMILY];
/** Row edits also reconcile the client detail cache, which holds the same fields. */
const CLIENT_ROW_AFFECTS = [CLIENTS_FAMILY, queryKeys.uhp.clientDetails()];
const DEFAULT_SOURCE_OPTIONS: ReadonlyArray<string> = [...UHP_CLIENT_SOURCE_DEFAULTS];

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

function clientFilterParams(
  search: string,
  outreachResultFilter: string,
  range: DateRangeValue
): Record<string, string> {
  const params: Record<string, string> = {};
  if (search.trim()) params.search = search.trim();
  if (outreachResultFilter !== FILTER_ALL_VALUE) params.outreachResult = outreachResultFilter;
  if (range.from && range.to) {
    const bounds = calendarDateRangeBounds(range.from, range.to, 'viewer');
    params.from = bounds.from;
    params.to = new Date(Date.parse(bounds.until) - 1).toISOString();
  }
  return params;
}

async function fetchClients(filters: Record<string, string>): Promise<ClientsPage> {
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

type CreateClientResult =
  | { kind: 'created'; id: string | null }
  | { kind: 'duplicate'; matches: Array<UhpClientContact> };

type CreateClientVariables = {
  payload: CreateClientPayload;
  optimisticClient: Client;
  listKey: ReturnType<typeof queryKeys.uhp.clients>;
};

type UpdateClientRowVariables = {
  client: Client;
  changes: ClientRowChanges;
  body: Record<string, unknown>;
};

type Metrics = {
  outreachAttempts: number;
  replies: number;
  clientsReachedOut: number;
  repliedAfterOutreach: number;
  reachedOutClientIds: Array<string>;
  repliedClientIds: Array<string>;
  activityReplyClientIds: Array<string>;
  responseRate: number;
  interested: number;
  declined: number;
  wellnessEvaluationsScheduled: number;
  callsScheduled: number;
};

const emptyMetrics: Metrics = {
  outreachAttempts: 0,
  replies: 0,
  clientsReachedOut: 0,
  repliedAfterOutreach: 0,
  reachedOutClientIds: [],
  repliedClientIds: [],
  activityReplyClientIds: [],
  responseRate: 0,
  interested: 0,
  declined: 0,
  wellnessEvaluationsScheduled: 0,
  callsScheduled: 0,
};

type MetricsPeriod = 'week' | 'last-week' | 'month' | 'quarter' | 'custom';
type CustomMetricsRange = DateRangeValue;

const PERIOD_OPTIONS = [
  { value: 'week', label: 'This week' },
  { value: 'last-week', label: 'Last week' },
  { value: 'month', label: 'This month' },
  { value: 'quarter', label: 'This quarter' },
  { value: 'custom', label: 'Custom range' },
] as const;

const CLIENTS_PER_PAGE = 10;
const TABLE_COLUMNS = 14;
const emptyOutreachResultCounts = { replied: 0, declined: 0, weForm: 0 };

function defaultCustomMetricsRange(now = new Date()): CustomMetricsRange {
  return {
    from: format(new Date(now.getFullYear(), now.getMonth(), 1), 'yyyy-MM-dd'),
    to: format(now, 'yyyy-MM-dd'),
  };
}

type LatestRequest = { id: number; outcome: Promise<boolean> };

/**
 * Starts one request in a series where only the newest may apply. A request a newer one
 * supersedes resolves to the newer one's outcome, so whoever waits on it learns whether the
 * page did refresh, never a false failure. Chains only run forward, so they cannot loop.
 */
function startLatestRequest(
  latest: MutableRefObject<LatestRequest>,
  run: (isLatest: () => boolean) => Promise<boolean>
): Promise<boolean> {
  const id = latest.current.id + 1;
  const isLatest = () => latest.current.id === id;
  latest.current = { id, outcome: Promise.resolve(false) };
  const outcome = run(isLatest).then((ok) => (isLatest() ? ok : latest.current.outcome));
  latest.current = { id, outcome };
  return outcome;
}

function shouldSurfaceMetricsError(isCurrentRequest: boolean, showLoading: boolean) {
  return isCurrentRequest && showLoading;
}

async function fetchMetrics(
  period: MetricsPeriod,
  customRange: CustomMetricsRange
): Promise<Metrics> {
  const now = new Date();
  const bounds =
    period === 'custom'
      ? calendarDateRangeBounds(customRange.from, customRange.to, 'viewer')
      : period === 'last-week'
        ? previousCalendarPeriodBounds('week', now, 'viewer')
        : calendarPeriodBounds(period, now, 'viewer');
  const from = bounds.from;
  const to =
    period === 'custom'
      ? new Date(Math.min(Date.parse(bounds.until) - 1, now.getTime())).toISOString()
      : period === 'last-week'
        ? new Date(Date.parse(bounds.until) - 1).toISOString()
        : now.toISOString();
  const response = await fetch(
    `/api/uhp/clients/metrics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    { cache: 'no-store' }
  );
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? 'Failed to refresh metrics');
  return payload.data;
}

type CreateClientPayload = {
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

export function UhpClientTrackerPage({
  isAdmin = false,
  canWrite = true,
}: {
  isAdmin?: boolean;
  /** False for read-only workspace users: create, delete and inline edit controls are off. */
  canWrite?: boolean;
}) {
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const formRef = useRef<HTMLFormElement>(null);
  const [newClientSource, setNewClientSource] = useState('');
  const [metrics, setMetrics] = useState<Metrics>(emptyMetrics);
  const [period, setPeriod] = useState<MetricsPeriod>('month');
  const [appliedCustomRange, setAppliedCustomRange] = useState<CustomMetricsRange>(() =>
    defaultCustomMetricsRange()
  );
  const metricsSelectionKey =
    period === 'custom' ? `custom:${appliedCustomRange.from}:${appliedCustomRange.to}` : period;
  const [loadedMetricsSelection, setLoadedMetricsSelection] = useState<string | null>(null);
  const [metricsError, setMetricsError] = useState(false);
  const { begin: beginMetricsRequest, isCurrent: isCurrentMetricsRequest } =
    usePeriodRequestGuard(metricsSelectionKey);
  const [search, setSearch] = useState('');
  const [outreachResultFilter, setOutreachResultFilter] = useState(FILTER_ALL_VALUE);
  const [clientFilterRange, setClientFilterRange] = useState<CustomMetricsRange>({
    from: '',
    to: '',
  });
  const [currentPage, setCurrentPage] = useState(1);
  const [metricsLoading, setMetricsLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  // Set only when the import dialog opens a client, so closing the detail returns there.
  const detailReturnFocusRef = useRef<HTMLElement | null>(null);
  const openClientFromImport = useCallback((clientId: string) => {
    const focused = document.activeElement;
    detailReturnFocusRef.current = focused instanceof HTMLElement ? focused : null;
    setSelectedClientId(clientId);
  }, []);
  const returnFocusFromDetail = useCallback((event: Event) => {
    const target = detailReturnFocusRef.current;
    detailReturnFocusRef.current = null;
    if (!target?.isConnected) return;
    event.preventDefault();
    target.focus();
  }, []);
  const [duplicateCheck, setDuplicateCheck] = useState<{
    payload: CreateClientPayload;
    matches: Array<UhpClientContact>;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [screenshot, setScreenshot] = useState<File | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [sendingTelegram, setSendingTelegram] = useState(false);

  async function sendTelegramUpdate() {
    setSendingTelegram(true);
    try {
      const response = await fetch('/api/uhp/clients/send-telegram', { method: 'POST' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'Failed to start Telegram delivery');
      addToast({
        variant: 'success',
        title: 'Weekly report requested',
        description: 'The outreach summary is being sent to the configured Telegram recipients.',
      });
    } catch (error) {
      addToast({
        variant: 'error',
        title: 'Could not send weekly report',
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    } finally {
      setSendingTelegram(false);
    }
  }

  // The list is a query per filter set; filter edits apply after a 250 ms pause.
  const clientFilters = useMemo(
    () => clientFilterParams(search, outreachResultFilter, clientFilterRange),
    [clientFilterRange, outreachResultFilter, search]
  );
  const [appliedClientFilters, setAppliedClientFilters] = useState(clientFilters);
  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedClientFilters(clientFilters), 250);
    return () => window.clearTimeout(timer);
  }, [clientFilters]);
  const clientsKey = useMemo(
    () => queryKeys.uhp.clients(appliedClientFilters),
    [appliedClientFilters]
  );
  const clientsQuery = useQuery({
    queryKey: clientsKey,
    queryFn: () => fetchClients(appliedClientFilters),
    placeholderData: keepPreviousData,
    staleTime: 0,
    retry: false,
  });
  const clients = clientsQuery.data?.clients ?? [];
  const outreachResultCounts = clientsQuery.data?.filterCounts ?? emptyOutreachResultCounts;
  const sourceOptions = clientsQuery.data?.sources ?? DEFAULT_SOURCE_OPTIONS;
  const loading = clientsQuery.isPending || clientsQuery.isPlaceholderData;

  const { isError: clientsFailed, errorUpdateCount, error: clientsError } = clientsQuery;
  const clientsErrorMessage = clientsError instanceof Error ? clientsError.message : null;
  const toastedClientErrors = useRef(0);
  useEffect(() => {
    if (!clientsFailed || errorUpdateCount <= toastedClientErrors.current) return;
    toastedClientErrors.current = errorUpdateCount;
    addToast({
      variant: 'error',
      title: 'Could not load the outreach tracker',
      description: clientsErrorMessage ?? 'Please try again.',
    });
  }, [addToast, clientsErrorMessage, clientsFailed, errorUpdateCount]);

  /**
   * Reloads the list; true once the current list's latest request succeeded. A reload
   * deferred behind a pending client edit has not happened yet, so it reports false
   * (the import dialog then keeps its refresh owed).
   */
  const loadClients = useCallback(async (): Promise<boolean> => {
    const { refreshed } = await invalidateAndWait(queryClient, CLIENT_LIST_AFFECTS);
    if (!refreshed) return false;
    const state = queryClient.getQueryState(clientsKey);
    return state?.status === 'success' && state.dataUpdatedAt >= state.errorUpdatedAt;
  }, [clientsKey, queryClient]);

  // Metrics refresh independently from the client list. This makes period changes immediate,
  // while mutation reconciliation can run in the background without hiding optimistic values.
  const metricsRequestRef = useRef<LatestRequest>({ id: 0, outcome: Promise.resolve(false) });
  const fetchLatestMetrics = useCallback(
    async (showLoading: boolean): Promise<boolean> => {
      const requestId = beginMetricsRequest();
      if (showLoading) {
        setMetricsLoading(true);
        setMetricsError(false);
      }
      try {
        const nextMetrics = await fetchMetrics(period, appliedCustomRange);
        if (!isCurrentMetricsRequest(metricsSelectionKey, requestId)) return false;
        setMetrics(nextMetrics);
        setLoadedMetricsSelection(metricsSelectionKey);
        return true;
      } catch (error) {
        if (
          !shouldSurfaceMetricsError(
            isCurrentMetricsRequest(metricsSelectionKey, requestId),
            showLoading
          )
        )
          return false;
        setMetricsError(true);
        addToast({
          variant: 'error',
          title: 'Could not refresh metrics',
          description: error instanceof Error ? error.message : 'Please try again.',
        });
        return false;
      } finally {
        if (isCurrentMetricsRequest(metricsSelectionKey, requestId)) setMetricsLoading(false);
      }
    },
    [
      addToast,
      appliedCustomRange,
      beginMetricsRequest,
      isCurrentMetricsRequest,
      metricsSelectionKey,
      period,
    ]
  );
  /** True once the latest metrics request (this one or a newer one) succeeded. */
  const refreshMetrics = useCallback(
    (showLoading = false) =>
      startLatestRequest(metricsRequestRef, () => fetchLatestMetrics(showLoading)),
    [fetchLatestMetrics]
  );

  useEffect(() => {
    void refreshMetrics(true);
  }, [refreshMetrics]);

  const totalPages = Math.max(Math.ceil(clients.length / CLIENTS_PER_PAGE), 1);
  const visibleClients = clients.slice(
    (currentPage - 1) * CLIENTS_PER_PAGE,
    currentPage * CLIENTS_PER_PAGE
  );

  useEffect(() => {
    setCurrentPage((page) => Math.min(page, totalPages));
  }, [totalPages]);

  function closeForm() {
    setShowForm(false);
    setDuplicateCheck(null);
    setScreenshot(null);
    setNewClientSource('');
  }

  function fillField(name: string, value: string | null) {
    const field = formRef.current?.elements.namedItem(name);
    if (value && field instanceof HTMLInputElement) field.value = value;
  }

  async function handleScreenshot(file: File | null) {
    if (!file) return;
    const invalid = validateUhpScreenshot(file);
    if (invalid) {
      addToast({ variant: 'error', title: 'Screenshot not added', description: invalid });
      return;
    }
    setScreenshot(file);
    setExtracting(true);
    try {
      const contact = await extractUhpContact(file);
      fillField('name', contact.name);
      fillField('phone', contact.phone);
      fillField('email', contact.email);
      fillField('outreachChannel', contact.channel);
      addToast({
        variant: contact.name || contact.phone ? 'success' : 'warning',
        title: contact.name || contact.phone ? 'Details read from screenshot' : 'No details found',
        description: 'Check the name and number before saving.',
      });
    } catch (error) {
      addToast({
        variant: 'error',
        title: 'Could not read the screenshot',
        description: error instanceof Error ? error.message : 'Enter the details manually.',
      });
    } finally {
      setExtracting(false);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLFormElement>) {
    const file = imageFromClipboard(event);
    if (!file) return;
    event.preventDefault();
    void handleScreenshot(file);
  }

  function createClient(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? '').trim() || undefined;
    const sourceUrl = normalizeUhpLink(String(form.get('sourceUrl') ?? ''));
    if (sourceUrl && !isUhpWebLink(sourceUrl)) {
      addToast({
        variant: 'error',
        title: 'Check the link',
        description: 'Enter a web address, for example instagram.com/username.',
      });
      return;
    }
    void submitClient({
      name: String(form.get('name')).trim(),
      clientType: String(form.get('clientType')),
      status: 'Prospect',
      leadOwner: text('leadOwner'),
      sourceName: text('sourceName'),
      sourceUrl: sourceUrl ?? undefined,
      email: text('email'),
      phone: text('phone'),
      logInitialOutreach: form.get('logInitialOutreach') === 'on',
      outreachChannel: text('outreachChannel'),
    });
  }

  const createClientMutation = useMutation({
    meta: { affects: CLIENT_LIST_AFFECTS },
    mutationFn: async ({ payload }: CreateClientVariables): Promise<CreateClientResult> => {
      const response = await fetch('/api/uhp/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = (await response.json()) as {
        data?: { id?: unknown };
        duplicates?: unknown;
        error?: string;
      };
      if (response.status === 409 && Array.isArray(result.duplicates)) {
        return { kind: 'duplicate', matches: result.duplicates as Array<UhpClientContact> };
      }
      if (!response.ok) throw new Error(result.error ?? 'Failed to create client');
      return { kind: 'created', id: typeof result.data?.id === 'string' ? result.data.id : null };
    },
    onMutate: async ({ optimisticClient, listKey }) => {
      await queryClient.cancelQueries({ queryKey: CLIENTS_FAMILY });
      queryClient.setQueryData<ClientsPage>(listKey, (page) =>
        page ? { ...page, clients: [optimisticClient, ...page.clients] } : page
      );
    },
    // A duplicate warning or a failed create removes only this create's temporary row.
    onSuccess: (result, { optimisticClient }) => {
      if (result.kind === 'duplicate') removeClientRow(queryClient, optimisticClient.id);
    },
    onError: (_error, { optimisticClient }) => removeClientRow(queryClient, optimisticClient.id),
    onSettled: () => requestInvalidate(queryClient, CLIENT_LIST_AFFECTS),
  });

  async function submitClient(payload: CreateClientPayload) {
    const optimisticClient: Client = {
      id: `optimistic-client-${crypto.randomUUID()}`,
      name: payload.name,
      client_type: payload.clientType,
      status: 'Prospect',
      interest_state: 'unknown',
      replied: false,
      called: false,
      we_form: false,
      we_call: false,
      lead_owner: payload.leadOwner ?? null,
      source_name: payload.sourceName ?? null,
      source_url: payload.sourceUrl ?? null,
      email: payload.email ?? null,
      phone: payload.phone ?? null,
      migration_review_required: false,
      updated_at: new Date().toISOString(),
    };
    setSaving(true);
    setDuplicateCheck(null);
    setCurrentPage(1);
    try {
      const result = await createClientMutation.mutateAsync({
        payload,
        optimisticClient,
        listKey: clientsKey,
      });
      if (result.kind === 'duplicate') {
        setDuplicateCheck({ payload, matches: result.matches });
        return;
      }
      const attachedScreenshot = screenshot;
      // Read the form through a ref: React nulls event.currentTarget once the handler awaits.
      formRef.current?.reset();
      closeForm();
      if (attachedScreenshot && result.id) {
        await uploadUhpScreenshot(result.id, attachedScreenshot).catch(() =>
          addToast({
            variant: 'warning',
            title: 'Client added, screenshot not saved',
            description: 'Open the client and attach it to a communication.',
          })
        );
      }
      await Promise.all([loadClients(), refreshMetrics()]);
      addToast({ variant: 'success', title: 'Client added to UHP' });
    } catch (error) {
      addToast({
        variant: 'error',
        title: 'Could not add client',
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    } finally {
      setSaving(false);
    }
  }

  // Optimistic: a single-field edit on the row being viewed. The list is not refetched
  // afterwards (it is ordered by updated_at, so the row would jump while being clicked);
  // only the client's detail cache and the metric cards are refreshed.
  const updateClientRowMutation = useMutation({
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
      // Cancelling an in-flight list load would drop it, so the list is then reloaded on settle.
      const interruptedLoad = queryClient.isFetching({ queryKey: CLIENTS_FAMILY }) > 0;
      await queryClient.cancelQueries({ queryKey: CLIENTS_FAMILY });
      patchClientRow(queryClient, client.id, changes);
      return { interruptedLoad };
    },
    onError: (_error, { client, changes }) => {
      // The pre-edit values may predate another pending edit; then the list is refetched.
      rollbackOrRefetch(queryClient, CLIENT_LIST_AFFECTS, () =>
        patchClientRow(queryClient, client.id, getClientRowRollback(client, changes))
      );
    },
    onSettled: (_data, _error, { client }, context) =>
      requestInvalidate(
        queryClient,
        context?.interruptedLoad
          ? [CLIENTS_FAMILY, queryKeys.uhp.client(client.id)]
          : [queryKeys.uhp.client(client.id)]
      ),
  });

  async function updateClientRow(
    client: Client,
    changes: ClientRowChanges,
    body: Record<string, unknown>,
    label: string
  ) {
    const nextReplied = changes.replied;
    const replyChanged = typeof nextReplied === 'boolean' && nextReplied !== client.replied;
    if (replyChanged) {
      setMetrics((current) => updateUhpReplyMetrics(current, client.id, nextReplied));
    }
    try {
      await updateClientRowMutation.mutateAsync({ client, changes, body });
      void refreshMetrics();
    } catch (error) {
      if (replyChanged) {
        setMetrics((current) => updateUhpReplyMetrics(current, client.id, client.replied));
      }
      addToast({
        variant: 'error',
        title: `Could not update ${label}`,
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    }
  }

  const deleteClientMutation = useMutation({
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

  async function deleteClient() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteClientMutation.mutateAsync(deleteTarget.id);
      addToast({ variant: 'success', title: 'Client deleted', description: deleteTarget.name });
      setDeleteTarget(null);
    } catch (error) {
      addToast({
        variant: 'error',
        title: 'Could not delete client',
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    } finally {
      setDeleting(false);
      void refreshMetrics();
    }
  }

  const metricCards = [
    ['Outreach attempts', metrics.outreachAttempts],
    ['Replies', metrics.replies],
    ['Response rate', `${metrics.responseRate}%`],
    ['Interested / declined', `${metrics.interested} / ${metrics.declined}`],
    ['Wellness evaluations', metrics.wellnessEvaluationsScheduled],
    ['Calls scheduled', metrics.callsScheduled],
  ];
  const outreachResultOptions = [
    { value: 'replied', label: `Replied (${outreachResultCounts.replied})` },
    { value: 'declined', label: `Declined (${outreachResultCounts.declined})` },
    { value: 'we-form', label: `Filled WE Form (${outreachResultCounts.weForm})` },
  ];

  return (
    <div className="space-y-6 p-4 sm:p-6 lg:p-8">
      <UhpWorkspaceHeader
        title="Outreach Tracker"
        description="The UHP source of truth for prospects, communication activity, outcomes, and scheduled appointments."
        actions={
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            {isAdmin && <UhpAccessManagerButton module="client_tracker" label="Outreach Tracker" />}
            <Button
              variant="outline"
              disabled={sendingTelegram}
              onClick={() => void sendTelegramUpdate()}
            >
              {sendingTelegram ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Send className="mr-2 h-4 w-4" />
              )}
              {sendingTelegram ? 'Sending report...' : 'Send Telegram report'}
            </Button>
            {canWrite && (
              <>
                <UhpImportContactsButton
                  sourceOptions={sourceOptions}
                  onImported={async () => {
                    const [list, metrics] = await Promise.all([loadClients(), refreshMetrics()]);
                    return list && metrics;
                  }}
                  onOpenClient={openClientFromImport}
                />
                <Button onClick={() => (showForm ? closeForm() : setShowForm(true))}>
                  <Plus className="mr-2 h-4 w-4" /> Add client
                </Button>
              </>
            )}
          </div>
        }
      />

      <MetricsPeriodSelect
        id="uhp-metrics-period"
        value={period}
        onValueChange={(value) => setPeriod(value as MetricsPeriod)}
        options={PERIOD_OPTIONS}
        className="w-[9rem]"
      />
      {period === 'custom' ? (
        <DateRangeFilter
          idPrefix="uhp-metrics"
          value={appliedCustomRange}
          onApply={setAppliedCustomRange}
          disabled={metricsLoading}
          maxDate={format(new Date(), 'yyyy-MM-dd')}
          helperText="Start and end dates are both included in the metrics."
        />
      ) : null}
      <p className="text-xs text-muted-foreground">
        Based on outreach logged in the selected period. Replies received later still count toward
        that period's response rate; the Updated column does not affect these cards.
      </p>

      <div
        className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6"
        aria-busy={
          metricsLoading || (loadedMetricsSelection !== metricsSelectionKey && !metricsError)
        }
        aria-live="polite"
      >
        {metricCards.map(([label, value]) => (
          <Card key={label}>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground">{label}</p>
              <p className="mt-1 text-2xl font-semibold">
                {metricsError && loadedMetricsSelection !== metricsSelectionKey ? (
                  '—'
                ) : metricsLoading || loadedMetricsSelection !== metricsSelectionKey ? (
                  <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                ) : (
                  value
                )}
              </p>
            </CardContent>
          </Card>
        ))}
      </div>

      {canWrite && showForm && (
        <Card>
          <CardContent className="p-5">
            <form
              ref={formRef}
              className="grid gap-4 md:grid-cols-3"
              onSubmit={createClient}
              onPaste={handlePaste}
            >
              <div className="space-y-1 md:col-span-3">
                <Label htmlFor="uhp-screenshot">Conversation screenshot (optional)</Label>
                <div className="flex flex-wrap items-center gap-3">
                  <Input
                    id="uhp-screenshot"
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="max-w-sm"
                    disabled={extracting}
                    onChange={(event) => {
                      void handleScreenshot(event.target.files?.[0] ?? null);
                      event.target.value = '';
                    }}
                  />
                  <span className="flex items-center gap-2 text-xs text-muted-foreground">
                    {extracting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" /> Reading name and number...
                      </>
                    ) : screenshot ? (
                      <>
                        <ImageUp className="h-4 w-4" /> {screenshot.name} will be attached
                      </>
                    ) : (
                      'Upload or paste (Ctrl+V) a chat screenshot to fill in the name and number.'
                    )}
                  </span>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="uhp-name">Name</Label>
                <Input id="uhp-name" name="name" maxLength={300} required />
              </div>
              <div className="space-y-1">
                <Label htmlFor="uhp-type">Client type</Label>
                <Select name="clientType" defaultValue={UHP_CLIENT_TYPE_VALUES[0]} required>
                  <SelectTrigger id="uhp-type" className="h-10">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {UHP_CLIENT_TYPE_VALUES.map((value) => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="uhp-owner">Lead owner</Label>
                <Input id="uhp-owner" name="leadOwner" maxLength={300} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="uhp-email">Email</Label>
                <Input id="uhp-email" name="email" type="email" maxLength={320} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="uhp-phone">Phone</Label>
                <Input id="uhp-phone" name="phone" maxLength={30} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="uhp-outreach-channel">Outreach channel</Label>
                <Input
                  id="uhp-outreach-channel"
                  name="outreachChannel"
                  maxLength={300}
                  placeholder="Telegram, phone, email..."
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="uhp-source">Source</Label>
                <UhpSourceSelect
                  id="uhp-source"
                  name="sourceName"
                  value={newClientSource}
                  options={sourceOptions}
                  onChange={setNewClientSource}
                />
              </div>
              <div className="space-y-1 md:col-span-2">
                <Label htmlFor="uhp-source-url">Link</Label>
                <Input
                  id="uhp-source-url"
                  name="sourceUrl"
                  inputMode="url"
                  maxLength={2048}
                  placeholder="Where you found the lead, e.g. instagram.com/username"
                />
              </div>
              <div className="flex items-center gap-2 md:col-span-3">
                <Checkbox id="uhp-log-outreach" name="logInitialOutreach" defaultChecked />
                <Label htmlFor="uhp-log-outreach">
                  I've already reached out (counts as an outreach attempt)
                </Label>
              </div>
              {duplicateCheck && (
                <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 md:col-span-3">
                  <p className="flex items-center gap-2 font-medium">
                    <AlertTriangle className="h-4 w-4" />A client with the same details is already
                    on file
                  </p>
                  <ul className="space-y-1">
                    {duplicateCheck.matches.map((match) => (
                      <li key={match.id} className="flex items-center justify-between gap-2">
                        <span>
                          {match.name}
                          {match.phone || match.email ? ` · ${match.phone ?? match.email}` : ''}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => setSelectedClientId(match.id)}
                        >
                          Open existing
                        </Button>
                      </li>
                    ))}
                  </ul>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saving}
                    onClick={() =>
                      void submitClient({ ...duplicateCheck.payload, allowDuplicate: true })
                    }
                  >
                    Add anyway
                  </Button>
                </div>
              )}
              <div className="flex items-end gap-2">
                <Button type="submit" disabled={saving || extracting}>
                  {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save
                </Button>
                <Button type="button" variant="outline" onClick={closeForm}>
                  Cancel
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-0">
          <div className="flex flex-wrap items-center gap-3 border-b p-4">
            <FilterSearchInput
              placeholder="Search name, email, or phone"
              value={search}
              onChange={(value) => {
                setSearch(value);
                setCurrentPage(1);
              }}
              className="sm:w-80"
            />
            <FilterSelect
              label="Outreach result"
              value={outreachResultFilter}
              onValueChange={(value) => {
                setOutreachResultFilter(value);
                setCurrentPage(1);
              }}
              options={outreachResultOptions}
            />
            <div className="flex flex-wrap gap-2" aria-live="polite">
              <Badge variant="outline">Replied: {outreachResultCounts.replied}</Badge>
              <Badge variant="outline">Declined: {outreachResultCounts.declined}</Badge>
              <Badge variant="outline">WE Form: {outreachResultCounts.weForm}</Badge>
            </div>
            <ClearFiltersButton
              count={
                Number(Boolean(search.trim())) +
                Number(outreachResultFilter !== FILTER_ALL_VALUE) +
                Number(Boolean(clientFilterRange.from && clientFilterRange.to))
              }
              onClear={() => {
                setSearch('');
                setOutreachResultFilter(FILTER_ALL_VALUE);
                setClientFilterRange({ from: '', to: '' });
                setCurrentPage(1);
              }}
            />
            <Button
              variant="outline"
              size="icon"
              onClick={() => void Promise.all([loadClients(), refreshMetrics(true)])}
              aria-label="Refresh"
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          </div>
          <div className="border-b p-4 pt-0">
            <DateRangeFilter
              idPrefix="uhp-client-filter"
              value={clientFilterRange}
              onApply={(value) => {
                setClientFilterRange(value);
                setCurrentPage(1);
              }}
              disabled={loading}
              maxDate={format(new Date(), 'yyyy-MM-dd')}
              helperText="Filters each result by when it was recorded. Start and end dates are included."
            />
          </div>
          {/* Columns keep their natural width and the table scrolls sideways instead of squeezing. */}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[128rem] whitespace-nowrap text-left text-sm">
              <thead className={`${tableHeaderClassName} ${tableHeadTextClassName}`}>
                <tr>
                  <th className="px-4 py-3">Client</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Owner</th>
                  <th className="px-4 py-3">Email</th>
                  <th className="px-4 py-3">Phone</th>
                  <th className="px-4 py-3">Call</th>
                  <th className="px-4 py-3">Replied</th>
                  <th className="px-4 py-3">Interest</th>
                  <th className="px-4 py-3">WE Form</th>
                  <th className="px-4 py-3">WE Call</th>
                  <th className="px-4 py-3">Updated</th>
                  <th className="px-4 py-3">Source</th>
                  <th className="px-4 py-3">Link</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={TABLE_COLUMNS} className="p-8 text-center text-muted-foreground">
                      <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
                      Loading clients...
                    </td>
                  </tr>
                ) : clients.length === 0 ? (
                  <tr>
                    <td colSpan={TABLE_COLUMNS} className="p-8 text-center text-muted-foreground">
                      No UHP clients match this view.
                    </td>
                  </tr>
                ) : (
                  visibleClients.map((client) => (
                    <tr
                      key={client.id}
                      className="cursor-pointer border-b last:border-0 hover:bg-muted/30"
                      tabIndex={0}
                      onClick={() => setSelectedClientId(client.id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setSelectedClientId(client.id);
                        }
                      }}
                    >
                      <td className="px-4 py-3 font-medium">
                        <span
                          className="inline-block max-w-[16rem] truncate align-bottom"
                          title={client.name}
                        >
                          {client.name}
                        </span>
                        {client.migration_review_required && (
                          <span className="ml-2 rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800">
                            Review
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">{client.client_type ?? 'Unassigned'}</td>
                      <td className="px-4 py-3">
                        {UHP_CLIENT_STATUS_VALUES.includes(
                          client.status as (typeof UHP_CLIENT_STATUS_VALUES)[number]
                        )
                          ? client.status
                          : 'Unknown'}
                      </td>
                      <td className="px-4 py-3">{client.lead_owner ?? '—'}</td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {client.email ? (
                          <span
                            className="inline-block max-w-[18rem] truncate align-bottom"
                            title={client.email}
                          >
                            {client.email}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{client.phone ?? '—'}</td>
                      <td
                        className="px-4 py-3"
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <Checkbox
                          aria-label={`Call: ${client.name}`}
                          checked={client.called}
                          disabled={!canWrite || client.id.startsWith('optimistic-client-')}
                          onCheckedChange={(checked) =>
                            void updateClientRow(
                              client,
                              { called: checked === true },
                              { called: checked === true },
                              'Call'
                            )
                          }
                        />
                      </td>
                      <td
                        className="px-4 py-3"
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <Checkbox
                          aria-label={`Replied: ${client.name}`}
                          checked={client.replied}
                          disabled={!canWrite || client.id.startsWith('optimistic-client-')}
                          onCheckedChange={(checked) =>
                            void updateClientRow(
                              client,
                              { replied: checked === true },
                              { replied: checked === true },
                              'Replied'
                            )
                          }
                        />
                      </td>
                      <td
                        className="px-4 py-3"
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <Select
                          value={client.interest_state}
                          disabled={!canWrite || client.id.startsWith('optimistic-client-')}
                          onValueChange={(value) =>
                            void updateClientRow(
                              client,
                              { interest_state: value },
                              { interestState: value },
                              'Interest'
                            )
                          }
                        >
                          <SelectTrigger
                            aria-label={`Interest: ${client.name}`}
                            className="h-8 w-[8.5rem]"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="unknown">Unknown</SelectItem>
                            <SelectItem value="interested">Interested</SelectItem>
                            <SelectItem value="declined">Declined</SelectItem>
                          </SelectContent>
                        </Select>
                      </td>
                      <td
                        className="px-4 py-3"
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <Checkbox
                          aria-label={`WE Form: ${client.name}`}
                          checked={client.we_form}
                          disabled={!canWrite || client.id.startsWith('optimistic-client-')}
                          onCheckedChange={(checked) =>
                            void updateClientRow(
                              client,
                              { we_form: checked === true },
                              { weForm: checked === true },
                              'WE Form'
                            )
                          }
                        />
                      </td>
                      <td
                        className="px-4 py-3"
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <Checkbox
                          aria-label={`WE Call: ${client.name}`}
                          checked={client.we_call}
                          disabled={!canWrite || client.id.startsWith('optimistic-client-')}
                          onCheckedChange={(checked) =>
                            void updateClientRow(
                              client,
                              { we_call: checked === true },
                              { weCall: checked === true },
                              'WE Call'
                            )
                          }
                        />
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {new Date(client.updated_at).toLocaleDateString()}
                      </td>
                      <td className="px-4 py-3">{client.source_name ?? '—'}</td>
                      <td
                        className="px-4 py-3"
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        {client.source_url ? (
                          <a
                            href={client.source_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={client.source_url}
                            className="inline-flex max-w-[12rem] items-center gap-1 text-primary hover:underline"
                          >
                            <span className="truncate">{uhpLinkLabel(client.source_url)}</span>
                            <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                          </a>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {clients.length > 0 && (
            <TrackerPagination
              page={currentPage}
              totalPages={totalPages}
              isLoading={loading}
              onPageChange={setCurrentPage}
            />
          )}
        </CardContent>
      </Card>
      <UhpClientDetailDialog
        clientId={selectedClientId}
        open={Boolean(selectedClientId)}
        onOpenChange={(open) => {
          if (!open) setSelectedClientId(null);
        }}
        sourceOptions={sourceOptions}
        canWrite={canWrite}
        onChanged={() => void Promise.all([loadClients(), refreshMetrics()])}
        onCloseAutoFocus={returnFocusFromDetail}
        onDelete={(client) => {
          setSelectedClientId(null);
          setDeleteTarget(client);
        }}
      />
      <ConfirmActionDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="Delete client?"
        description={`${deleteTarget?.name ?? 'This client'} and their activity will be removed from the Outreach Tracker.`}
        confirmLabel="Delete client"
        isPending={deleting}
        onConfirm={() => void deleteClient()}
      />
    </div>
  );
}
