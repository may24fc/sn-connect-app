'use client';

import {
  calendarMonthKey,
  calendarQuarterKeyFromMonth,
  calendarQuarterMonthRange,
  calendarQuarterOptions,
} from '@/lib/metrics-period';
import { requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { UHP_VP_CATEGORY_LABELS } from '@/lib/uhp';
import {
  type VolumePointMonthlyActual,
  type VolumePointStandardTarget,
  resolveVolumePointTargets,
} from '@/lib/uhp-volume-points';
import {
  Button,
  Card,
  CardContent,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useToast,
} from '@hr-portal/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Pencil, Plus, RefreshCw, Send, Trash2 } from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { UhpAccessManagerButton } from './UhpAccessManagerDialog';
import { UhpVolumePointsChart } from './UhpVolumePointsChart';
import { UhpWorkspaceHeader } from './UhpWorkspaceHeader';

type CategorySummary = {
  category: string;
  actualVp: number;
  targetVp: number;
  forecastVp: number;
  targetPercent: number;
  forecastPercent: number;
};
type Summary = {
  reportingMonth: string;
  categories: Array<CategorySummary>;
  totalActualVp: number;
  totalTargetVp: number;
  totalForecastVp: number;
  standardTargets: Array<VolumePointStandardTarget>;
  effectiveTargets: ReturnType<typeof resolveVolumePointTargets>;
  overall: Array<VolumePointMonthlyActual>;
  finalizedMonths: Array<string>;
};
type TargetDrafts = Record<string, { targetVp: number; forecastVp: number }>;
type TargetScope = 'month' | 'standards';
type Entry = {
  id: string;
  member_name: string;
  category: string;
  order_date: string;
  order_id: string | null;
  volume_points: number;
  amount: number | null;
  currency: string | null;
};
type PeriodMode = 'month' | 'quarter';

function updateSummaryTargets(
  summary: Summary,
  drafts: TargetDrafts,
  scope: TargetScope | 'reset'
): Summary {
  const month = summary.reportingMonth.slice(0, 7);
  const standards =
    scope === 'standards'
      ? Object.entries(drafts).map(([category, row]) => ({
          category,
          target_vp: row.targetVp,
          forecast_vp: row.forecastVp,
          effective_from: '2026-11-01',
        }))
      : summary.standardTargets;
  const overrides =
    scope === 'reset'
      ? []
      : scope === 'month'
        ? Object.entries(drafts).map(([category, row]) => ({
            reporting_month: `${month}-01`,
            category,
            target_vp: row.targetVp,
            forecast_vp: row.forecastVp,
          }))
        : (summary.effectiveTargets ?? []).filter((row) => row.source === 'override');
  const effectiveTargets = resolveVolumePointTargets(
    summary.categories.map((row) => row.category),
    month,
    month,
    overrides,
    standards ?? []
  );
  const categories = summary.categories.map((row) => {
    const target = effectiveTargets.find((item) => item.category === row.category);
    const targetVp = target?.target_vp ?? 0;
    const forecastVp = target?.forecast_vp ?? 0;
    return {
      ...row,
      targetVp,
      forecastVp,
      targetPercent: targetVp ? Math.round((row.actualVp / targetVp) * 1000) / 10 : 0,
      forecastPercent: forecastVp ? Math.round((row.actualVp / forecastVp) * 1000) / 10 : 0,
    };
  });
  return {
    ...summary,
    categories,
    standardTargets: standards ?? [],
    effectiveTargets,
    totalTargetVp: categories.reduce((sum, row) => sum + row.targetVp, 0),
    totalForecastVp: categories.reduce((sum, row) => sum + row.forecastVp, 0),
  };
}

function updateSummaryEntries(
  summary: Summary | null,
  previous: Entry | null,
  next: Entry | null
): Summary | null {
  if (!summary) return summary;
  const previousVp = previous ? Number(previous.volume_points) : 0;
  const nextVp = next ? Number(next.volume_points) : 0;
  const finalized = new Set(summary.finalizedMonths ?? []);
  const previousMonth = previous ? `${previous.order_date.slice(0, 7)}-01` : null;
  const nextMonth = next ? `${next.order_date.slice(0, 7)}-01` : null;
  const actuals = new Map((summary.overall ?? []).map((row) => [row.reportingMonth, row]));
  for (const [entryMonth, delta] of [
    [previousMonth, -previousVp],
    [nextMonth, nextVp],
  ] as const) {
    if (!entryMonth || finalized.has(entryMonth)) continue;
    const row = actuals.get(entryMonth);
    if (row?.source === 'final') continue;
    actuals.set(entryMonth, {
      reportingMonth: entryMonth,
      volumePoints: (row?.volumePoints ?? 0) + delta,
      source: 'orders',
    });
  }
  return {
    ...summary,
    totalActualVp:
      summary.totalActualVp -
      (previousMonth && !finalized.has(previousMonth) ? previousVp : 0) +
      (nextMonth && !finalized.has(nextMonth) ? nextVp : 0),
    overall: [...actuals.values()],
    categories: summary.categories.map((item) => {
      let actualVp = item.actualVp;
      if (previous?.category === item.category) actualVp -= previousVp;
      if (next?.category === item.category) actualVp += nextVp;
      return {
        ...item,
        actualVp,
        targetPercent: item.targetVp ? Math.round((actualVp / item.targetVp) * 1000) / 10 : 0,
        forecastPercent: item.forecastVp ? Math.round((actualVp / item.forecastVp) * 1000) / 10 : 0,
      };
    }),
  };
}

type PeriodData = { summary: Summary; entries: Array<Entry> };
type PeriodQueryKey = ReturnType<typeof queryKeys.uhp.volumePointsPeriod>;
type SaveEntryVariables = { queryKey: PeriodQueryKey; editing: Entry | null; entry: Entry };
type DeleteEntryVariables = { queryKey: PeriodQueryKey; entry: Entry };
type SaveTargetsVariables = {
  queryKey: PeriodQueryKey;
  drafts: TargetDrafts;
  scope: TargetScope;
  reset: boolean;
  reportingMonth: string;
};

/** Every Volume Points change touches, and reconciles, all loaded periods. */
const VOLUME_POINTS_AFFECTS = [queryKeys.uhp.volumePoints()];
const OPTIMISTIC_ID_PREFIX = 'optimistic-vp-';

/** A row created optimistically has no server id until its POST returns. */
function hasServerId(entry: Entry): boolean {
  return !entry.id.startsWith(OPTIMISTIC_ID_PREFIX);
}

async function readPayload(response: Response): Promise<{ data?: unknown; error?: string }> {
  return (await response.json()) as { data?: unknown; error?: string };
}

async function fetchPeriod(fromMonth: string, toMonth: string): Promise<PeriodData> {
  const query = new URLSearchParams({ fromMonth, toMonth });
  const [summaryResponse, entriesResponse] = await Promise.all([
    fetch(`/api/uhp/volume-points/summary?${query}`),
    fetch(`/api/uhp/volume-points/entries?${query}`),
  ]);
  const summaryPayload = await readPayload(summaryResponse);
  const entriesPayload = await readPayload(entriesResponse);
  if (!(summaryResponse.ok && entriesResponse.ok))
    throw new Error(summaryPayload.error ?? entriesPayload.error ?? 'Failed to load volume points');
  return {
    summary: summaryPayload.data as Summary,
    entries: entriesPayload.data as Array<Entry>,
  };
}

export function UhpVolumePointsPage({ isAdmin = false }: { isAdmin?: boolean }) {
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const currentMonth = useMemo(() => calendarMonthKey(new Date(), 'viewer'), []);
  const [periodMode, setPeriodMode] = useState<PeriodMode>('month');
  const [month, setMonth] = useState(currentMonth);
  const [quarter, setQuarter] = useState(() => calendarQuarterKeyFromMonth(currentMonth));
  const periodRange =
    periodMode === 'month'
      ? { fromMonth: month, toMonth: month }
      : calendarQuarterMonthRange(quarter);
  const periodQueryKey = queryKeys.uhp.volumePointsPeriod(
    periodRange.fromMonth,
    periodRange.toMonth
  );
  const quarterOptions = useMemo(() => calendarQuarterOptions(currentMonth), [currentMonth]);
  const periodQuery = useQuery({
    queryKey: periodQueryKey,
    queryFn: () => fetchPeriod(periodRange.fromMonth, periodRange.toMonth),
    retry: false,
  });
  const summary = periodQuery.data?.summary ?? null;
  const entries = periodQuery.data?.entries ?? [];
  const [sendingTelegram, setSendingTelegram] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingEntry, setEditingEntry] = useState<Entry | null>(null);
  const [showTargets, setShowTargets] = useState(false);
  const [targetScope, setTargetScope] = useState<TargetScope>('month');
  const [targetDrafts, setTargetDrafts] = useState<TargetDrafts>({});
  const monthLabel = new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const hasMonthOverrides = summary?.effectiveTargets?.some((row) => row.source === 'override');

  const { isError: loadFailed, errorUpdateCount, error: loadError } = periodQuery;
  const loadErrorMessage = loadError instanceof Error ? loadError.message : null;
  const toastedLoadErrors = useRef(0);
  useEffect(() => {
    if (!loadFailed || errorUpdateCount <= toastedLoadErrors.current) return;
    toastedLoadErrors.current = errorUpdateCount;
    addToast({
      variant: 'error',
      title: 'Could not load volume points',
      description: loadErrorMessage ?? 'Please try again.',
    });
  }, [addToast, errorUpdateCount, loadErrorMessage, loadFailed]);

  const saveEntryMutation = useMutation({
    meta: { affects: VOLUME_POINTS_AFFECTS },
    mutationFn: async ({ editing, entry }: SaveEntryVariables): Promise<Entry> => {
      const response = await fetch(
        editing ? `/api/uhp/volume-points/entries/${editing.id}` : '/api/uhp/volume-points/entries',
        {
          method: editing ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reportingMonth: `${entry.order_date.slice(0, 7)}-01`,
            category: entry.category,
            memberName: entry.member_name,
            orderDate: entry.order_date,
            orderId: entry.order_id || undefined,
            volumePoints: entry.volume_points,
            amount: entry.amount ?? undefined,
            currency: entry.amount === null ? undefined : 'PHP',
          }),
        }
      );
      const payload = await readPayload(response);
      if (!response.ok) throw new Error(payload.error ?? 'Failed to add entry');
      return payload.data as Entry;
    },
    onMutate: async ({ queryKey, editing, entry }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.uhp.volumePoints() });
      const previous = queryClient.getQueryData<PeriodData>(queryKey);
      queryClient.setQueryData<PeriodData>(queryKey, (current) =>
        current
          ? {
              summary: updateSummaryEntries(current.summary, editing, entry) ?? current.summary,
              entries: editing
                ? current.entries.map((item) => (item.id === editing.id ? entry : item))
                : [entry, ...current.entries],
            }
          : current
      );
      return { previous };
    },
    onSuccess: (saved, { queryKey, entry }) => {
      // Swap the optimistic row (or the pre-edit values) for the server record,
      // so the row gets its real id and its row actions unlock.
      queryClient.setQueryData<PeriodData>(queryKey, (current) =>
        current
          ? {
              ...current,
              entries: current.entries.map((item) => (item.id === entry.id ? saved : item)),
            }
          : current
      );
    },
    onError: (_error, { queryKey, editing, entry }, context) => {
      if (!editing) {
        // A failed create removes only its own temporary row and VP delta;
        // that inverse is exact even while other mutations are in flight.
        queryClient.setQueryData<PeriodData>(queryKey, (current) =>
          current
            ? {
                summary: updateSummaryEntries(current.summary, entry, null) ?? current.summary,
                entries: current.entries.filter((item) => item.id !== entry.id),
              }
            : current
        );
        return;
      }
      if (!context) return;
      rollbackOrRefetch(queryClient, VOLUME_POINTS_AFFECTS, () =>
        queryClient.setQueryData(queryKey, context.previous)
      );
    },
    onSettled: () => {
      requestInvalidate(queryClient, VOLUME_POINTS_AFFECTS);
    },
  });

  const deleteEntryMutation = useMutation({
    meta: { affects: VOLUME_POINTS_AFFECTS },
    mutationFn: async ({ entry }: DeleteEntryVariables) => {
      const response = await fetch(`/api/uhp/volume-points/entries/${entry.id}`, {
        method: 'DELETE',
      });
      const payload = await readPayload(response);
      if (!response.ok) throw new Error(payload.error ?? 'Failed to delete entry');
    },
    onMutate: async ({ queryKey, entry }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.uhp.volumePoints() });
      const previous = queryClient.getQueryData<PeriodData>(queryKey);
      queryClient.setQueryData<PeriodData>(queryKey, (current) =>
        current
          ? {
              summary: updateSummaryEntries(current.summary, entry, null) ?? current.summary,
              entries: current.entries.filter((item) => item.id !== entry.id),
            }
          : current
      );
      return { previous };
    },
    onSuccess: () => addToast({ variant: 'success', title: 'Volume-point entry removed' }),
    onError: (error, { queryKey }, context) => {
      addToast({
        variant: 'error',
        title: 'Could not remove entry',
        description: error instanceof Error ? error.message : 'Please try again.',
      });
      if (!context) return;
      rollbackOrRefetch(queryClient, VOLUME_POINTS_AFFECTS, () =>
        queryClient.setQueryData(queryKey, context.previous)
      );
    },
    onSettled: () => {
      requestInvalidate(queryClient, VOLUME_POINTS_AFFECTS);
    },
  });

  const saveTargetsMutation = useMutation({
    meta: { affects: VOLUME_POINTS_AFFECTS },
    mutationFn: async ({ drafts, scope, reset, reportingMonth }: SaveTargetsVariables) => {
      const response = await fetch('/api/uhp/volume-points/targets', {
        method: reset ? 'DELETE' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          reportingMonth,
          targets: Object.entries(drafts).map(([category, values]) => ({
            category,
            ...values,
          })),
        }),
      });
      const payload = await readPayload(response);
      if (!response.ok) throw new Error(payload.error ?? 'Failed to save targets');
    },
    onMutate: async ({ queryKey, drafts, scope, reset }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.uhp.volumePoints() });
      const previous = queryClient.getQueryData<PeriodData>(queryKey);
      queryClient.setQueryData<PeriodData>(queryKey, (current) =>
        current
          ? {
              ...current,
              summary: updateSummaryTargets(current.summary, drafts, reset ? 'reset' : scope),
            }
          : current
      );
      return { previous };
    },
    onError: (_error, { queryKey }, context) => {
      if (!context) return;
      rollbackOrRefetch(queryClient, VOLUME_POINTS_AFFECTS, () =>
        queryClient.setQueryData(queryKey, context.previous)
      );
    },
    onSettled: () => {
      requestInvalidate(queryClient, VOLUME_POINTS_AFFECTS);
    },
  });

  const saving = saveEntryMutation.isPending;
  const savingTargets = saveTargetsMutation.isPending;
  const periodReady = Boolean(periodQuery.data) && !periodQuery.isError && !periodQuery.isFetching;

  async function addEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const orderId = String(form.get('orderId') || '') || null;
    const amount = form.get('amount') ? Number(form.get('amount')) : null;
    const editing = editingEntry;
    const entry: Entry = {
      id: editing?.id ?? `${OPTIMISTIC_ID_PREFIX}${crypto.randomUUID()}`,
      member_name: String(form.get('memberName')),
      category: String(form.get('category')),
      order_date: String(form.get('orderDate')),
      order_id: orderId,
      volume_points: Number(form.get('volumePoints')),
      amount,
      currency: amount === null ? null : 'PHP',
    };
    try {
      await saveEntryMutation.mutateAsync({ queryKey: periodQueryKey, editing, entry });
      setShowForm(false);
      setEditingEntry(null);
      formElement.reset();
      addToast({
        variant: 'success',
        title: editing ? 'Volume-point entry updated' : 'Volume points added',
      });
    } catch (error) {
      addToast({
        variant: 'error',
        title: 'Could not add volume points',
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    }
  }

  function deleteEntry(entry: Entry) {
    deleteEntryMutation.mutate({ queryKey: periodQueryKey, entry });
  }

  async function sendTelegramUpdate() {
    setSendingTelegram(true);
    try {
      const response = await fetch('/api/uhp/volume-points/send-telegram', { method: 'POST' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'Failed to start Telegram delivery');
      addToast({
        variant: 'success',
        title: 'Telegram update requested',
        description: 'The latest Volume Points digest is being sent to the configured recipients.',
      });
    } catch (error) {
      addToast({
        variant: 'error',
        title: 'Could not send Telegram update',
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    } finally {
      setSendingTelegram(false);
    }
  }

  function openTargets(scope: TargetScope) {
    setTargetScope(scope);
    setTargetDrafts(
      Object.fromEntries(
        (summary?.categories ?? []).map((row) => [
          row.category,
          scope === 'standards'
            ? {
                targetVp: Number(
                  summary?.standardTargets?.find((item) => item.category === row.category)
                    ?.target_vp ?? 0
                ),
                forecastVp: Number(
                  summary?.standardTargets?.find((item) => item.category === row.category)
                    ?.forecast_vp ?? 0
                ),
              }
            : { targetVp: row.targetVp, forecastVp: row.forecastVp },
        ])
      )
    );
    setShowTargets(true);
  }

  async function saveTargets(event?: FormEvent<HTMLFormElement>, reset = false) {
    event?.preventDefault();
    if (!summary) return;
    const scope = targetScope;
    try {
      await saveTargetsMutation.mutateAsync({
        queryKey: periodQueryKey,
        drafts: targetDrafts,
        scope,
        reset,
        reportingMonth: `${month}-01`,
      });
      setShowTargets(false);
      addToast({
        variant: 'success',
        title: reset
          ? 'Month now uses standards'
          : scope === 'standards'
            ? 'Standard targets and forecasts saved'
            : `Targets and forecasts saved for ${monthLabel}`,
      });
    } catch (error) {
      addToast({
        variant: 'error',
        title: 'Could not save targets',
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    }
  }

  return (
    <div className="space-y-6 p-4 sm:p-6 lg:p-8">
      <UhpWorkspaceHeader
        title="Volume Points Tracker"
        description="Monthly, quarterly, and overall UHP volume points, migrated from the manual workbook. The daily Telegram digest is sent at 12:00 PM PHT even when nothing changed."
        actions={
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            {isAdmin && <UhpAccessManagerButton module="volume_points" label="Volume Points" />}
            <Button
              variant="outline"
              className="sm:min-w-48"
              disabled={sendingTelegram}
              onClick={() => void sendTelegramUpdate()}
            >
              {sendingTelegram ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Send className="mr-2 h-4 w-4" />
              )}
              {sendingTelegram ? 'Sending update...' : 'Send Telegram update'}
            </Button>
            <Button
              className="sm:min-w-32"
              disabled={savingTargets}
              onClick={() => {
                setEditingEntry(null);
                setShowForm((value) => !value);
              }}
            >
              <Plus className="mr-2 h-4 w-4" />
              Add entry
            </Button>
          </div>
        }
      />
      <Card>
        <CardContent className="flex flex-col gap-4 p-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="vp-period-mode">View by</Label>
              <Select
                value={periodMode}
                disabled={savingTargets}
                onValueChange={(value) => {
                  const nextMode = value as PeriodMode;
                  setPeriodMode(nextMode);
                  setShowTargets(false);
                }}
              >
                <SelectTrigger id="vp-period-mode" className="w-full sm:w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="month">Month</SelectItem>
                  <SelectItem value="quarter">Quarter</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="vp-period">Period</Label>
              {periodMode === 'month' ? (
                <Input
                  id="vp-period"
                  type="month"
                  value={month}
                  disabled={savingTargets}
                  onChange={(event) => {
                    if (event.target.value) {
                      setShowTargets(false);
                      setMonth(event.target.value);
                    }
                  }}
                  className="w-full sm:w-48"
                />
              ) : (
                <Select value={quarter} onValueChange={setQuarter}>
                  <SelectTrigger id="vp-period" className="w-full sm:w-56">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {quarterOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          </div>
          {periodMode === 'month' ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                variant="outline"
                onClick={() => openTargets('standards')}
                disabled={!periodReady || savingTargets || saving}
              >
                Edit standards
              </Button>
              <Button
                variant="outline"
                onClick={() => openTargets('month')}
                disabled={!periodReady || savingTargets || saving}
              >
                Edit this month
              </Button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Quarterly targets and forecasts are the totals of their three months.
            </p>
          )}
        </CardContent>
      </Card>
      {showForm && (
        <Card>
          <CardContent className="p-5">
            <form
              key={editingEntry?.id ?? 'new'}
              className="grid gap-4 md:grid-cols-3"
              onSubmit={addEntry}
            >
              <div className="space-y-1">
                <Label htmlFor="vp-member">Member</Label>
                <Input
                  id="vp-member"
                  name="memberName"
                  maxLength={300}
                  defaultValue={editingEntry?.member_name}
                  required
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="vp-category">Category</Label>
                <Select name="category" defaultValue={editingEntry?.category ?? 'personal'}>
                  <SelectTrigger id="vp-category" className="h-10">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(UHP_VP_CATEGORY_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="vp-date">Order date</Label>
                <Input
                  id="vp-date"
                  name="orderDate"
                  type="date"
                  min={`${periodRange.fromMonth}-01`}
                  max={`${periodRange.toMonth}-${new Date(Number(periodRange.toMonth.slice(0, 4)), Number(periodRange.toMonth.slice(5)), 0).getDate()}`}
                  defaultValue={
                    editingEntry?.order_date ??
                    (currentMonth >= periodRange.fromMonth && currentMonth <= periodRange.toMonth
                      ? new Date().toISOString().slice(0, 10)
                      : `${periodRange.fromMonth}-01`)
                  }
                  required
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="vp-order">Order ID</Label>
                <Input
                  id="vp-order"
                  name="orderId"
                  maxLength={300}
                  defaultValue={editingEntry?.order_id ?? ''}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="vp-points">Volume points</Label>
                <Input
                  id="vp-points"
                  name="volumePoints"
                  type="number"
                  min="0"
                  step="0.01"
                  required
                  defaultValue={editingEntry?.volume_points}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="vp-amount">Amount (PHP)</Label>
                <Input
                  id="vp-amount"
                  name="amount"
                  type="number"
                  min="0"
                  step="0.01"
                  defaultValue={editingEntry?.amount ?? ''}
                />
              </div>
              <div className="flex gap-2 md:col-span-3">
                <Button type="submit" disabled={saving}>
                  {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {editingEntry ? 'Update' : 'Save'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setShowForm(false);
                    setEditingEntry(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
      {showTargets && (
        <Card>
          <CardContent className="space-y-4 p-5">
            <form className="space-y-4" onSubmit={(event) => void saveTargets(event)}>
              <div>
                <h2 className="font-semibold">
                  {targetScope === 'standards'
                    ? 'Standard monthly targets and forecasts'
                    : `Targets and forecasts for ${monthLabel}`}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {targetScope === 'standards'
                    ? 'Used from November 2026 onward whenever a category has no saved monthly override. Existing monthly overrides stay unchanged.'
                    : 'Changes apply only to this month. Other months and the standards stay unchanged.'}
                </p>
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                {summary?.categories.map((row) => (
                  <fieldset
                    key={row.category}
                    disabled={savingTargets}
                    className="grid grid-cols-2 gap-2 rounded-md border p-3"
                  >
                    <legend className="px-1 text-sm font-medium">
                      {UHP_VP_CATEGORY_LABELS[row.category as keyof typeof UHP_VP_CATEGORY_LABELS]}
                    </legend>
                    <div>
                      <Label htmlFor={`vp-target-${row.category}`}>Target VP</Label>
                      <Input
                        id={`vp-target-${row.category}`}
                        type="number"
                        min="0"
                        max="9999999999.99"
                        step="0.01"
                        required
                        value={targetDrafts[row.category]?.targetVp ?? 0}
                        onChange={(event) =>
                          setTargetDrafts((current) => ({
                            ...current,
                            [row.category]: {
                              ...(current[row.category] ?? { forecastVp: 0 }),
                              targetVp: Number(event.target.value),
                            },
                          }))
                        }
                      />
                    </div>
                    <div>
                      <Label htmlFor={`vp-forecast-${row.category}`}>Forecast VP</Label>
                      <Input
                        id={`vp-forecast-${row.category}`}
                        type="number"
                        min="0"
                        max="9999999999.99"
                        step="0.01"
                        required
                        value={targetDrafts[row.category]?.forecastVp ?? 0}
                        onChange={(event) =>
                          setTargetDrafts((current) => ({
                            ...current,
                            [row.category]: {
                              ...(current[row.category] ?? { targetVp: 0 }),
                              forecastVp: Number(event.target.value),
                            },
                          }))
                        }
                      />
                    </div>
                  </fieldset>
                ))}
              </div>
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                <Button type="submit" disabled={savingTargets}>
                  {savingTargets
                    ? 'Saving...'
                    : targetScope === 'standards'
                      ? 'Save standards'
                      : 'Save for this month'}
                </Button>
                {targetScope === 'month' && hasMonthOverrides && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={savingTargets}
                    onClick={() => void saveTargets(undefined, true)}
                  >
                    Use standards for this month
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  disabled={savingTargets}
                  onClick={() => setShowTargets(false)}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
      {periodQuery.isPending ? (
        <div className="py-16 text-center text-muted-foreground">
          <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
          Loading volume points...
        </div>
      ) : !periodQuery.data ? (
        <div className="py-16 text-center text-muted-foreground">
          Could not load volume points for this period.
          <Button variant="outline" className="ml-3" onClick={() => void periodQuery.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          {periodMode === 'month' && (
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {hasMonthOverrides
                ? 'This month has saved overrides. Categories without overrides use the standards.'
                : month >= '2026-11'
                  ? summary?.standardTargets?.length
                    ? 'This month uses the standard targets and forecasts.'
                    : 'No standards are saved yet. Edit standards to set reusable monthly goals.'
                  : 'Standard targets start in November 2026. You can set overrides for this month.'}
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-3">
            <Card>
              <CardContent className="p-5">
                <p className="text-sm text-muted-foreground">Actual VP</p>
                <p className="mt-1 text-3xl font-semibold">
                  {summary?.totalActualVp.toLocaleString() ?? 0}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-5">
                <p className="text-sm text-muted-foreground">Target VP</p>
                <p className="mt-1 text-3xl font-semibold">
                  {summary?.totalTargetVp.toLocaleString() ?? 0}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-5">
                <p className="text-sm text-muted-foreground">Forecast VP</p>
                <p className="mt-1 text-3xl font-semibold">
                  {summary?.totalForecastVp.toLocaleString() ?? 0}
                </p>
              </CardContent>
            </Card>
          </div>
          <UhpVolumePointsChart
            actuals={summary?.overall ?? []}
            periodYear={periodRange.fromMonth.slice(0, 4)}
          />
          <Card>
            <CardContent className="p-0">
              <div className="flex items-center justify-between border-b p-4 font-medium">
                <span>Category progress</span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void periodQuery.refetch()}
                  disabled={savingTargets}
                  aria-label="Refresh volume points"
                >
                  <RefreshCw className="h-4 w-4" />
                </Button>
              </div>
              {Boolean(summary?.finalizedMonths?.length) && (
                <p className="border-b px-4 py-3 text-sm text-muted-foreground">
                  Actual VP includes approved final monthly totals for this period. Category
                  progress and entries below show tracked orders only; historical category/member
                  details were not supplied and may not add up to the final total.
                </p>
              )}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Category</TableHead>
                    <TableHead>Actual</TableHead>
                    <TableHead>Target</TableHead>
                    <TableHead>Target %</TableHead>
                    <TableHead>Forecast</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {summary?.categories.map((row) => (
                    <TableRow key={row.category}>
                      <TableCell className="font-medium">
                        {
                          UHP_VP_CATEGORY_LABELS[
                            row.category as keyof typeof UHP_VP_CATEGORY_LABELS
                          ]
                        }
                      </TableCell>
                      <TableCell>{row.actualVp.toLocaleString()}</TableCell>
                      <TableCell>{row.targetVp.toLocaleString()}</TableCell>
                      <TableCell>{row.targetPercent}%</TableCell>
                      <TableCell>{row.forecastVp.toLocaleString()}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-0">
              <div className="border-b p-4 font-medium">Entries ({entries.length})</div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Member</TableHead>
                    <TableHead>Category</TableHead>
                    <TableHead>Order</TableHead>
                    <TableHead>VP</TableHead>
                    <TableHead>Amount</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.length ? (
                    entries.map((entry) => (
                      <TableRow key={entry.id}>
                        <TableCell>{entry.order_date}</TableCell>
                        <TableCell className="font-medium">{entry.member_name}</TableCell>
                        <TableCell>
                          {
                            UHP_VP_CATEGORY_LABELS[
                              entry.category as keyof typeof UHP_VP_CATEGORY_LABELS
                            ]
                          }
                        </TableCell>
                        <TableCell>{entry.order_id ?? '—'}</TableCell>
                        <TableCell>{Number(entry.volume_points).toLocaleString()}</TableCell>
                        <TableCell>
                          {entry.amount == null
                            ? '—'
                            : `${entry.currency ?? ''} ${Number(entry.amount).toLocaleString()}`}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1">
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!hasServerId(entry)}
                              onClick={() => {
                                setEditingEntry(entry);
                                setShowForm(true);
                              }}
                              aria-label={`Edit ${entry.member_name}`}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!hasServerId(entry)}
                              onClick={() => deleteEntry(entry)}
                              aria-label={`Delete ${entry.member_name}`}
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))
                  ) : (
                    <TableRow>
                      <TableCell colSpan={7} className="p-8 text-center text-muted-foreground">
                        No entries for this period.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
