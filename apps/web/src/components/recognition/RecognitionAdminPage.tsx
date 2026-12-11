'use client';

import { ConfirmActionDialog } from '@/components/ConfirmActionDialog';
import {
  ClearFiltersButton,
  FilterSearchInput,
  FilterSelect,
} from '@/components/data-display/FilterControls';
import {
  Badge,
  Button,
  PageTitle,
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
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
} from '@hr-portal/ui';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

type PeriodType = 'weekly' | 'monthly';
type WorkspaceView = PeriodType | 'history';
type Selection = {
  recipientUserId: string;
  category: string | null;
  publicReason: string;
  evidenceRefs: Array<string>;
};
type Period = {
  id: string;
  period_type: PeriodType;
  period_start: string;
  period_end: string;
  status: string;
  public_intro: string | null;
  reviewed_at?: string | null;
  published_at?: string | null;
  telegram_message_id?: number | null;
  last_error?: string | null;
};
type Evidence = {
  id: string;
  source: string;
  userId: string;
  category: string;
  summary: string;
  occurredAt?: string | null;
  evidenceUrl?: string | null;
  person: { name: string } | null;
  recentlyRecognized: boolean;
  nominationStatus?: string;
};
interface Workspace {
  period: Period;
  selections: Array<{
    recipient_user_id: string;
    category: string | null;
    public_reason: string;
    evidence_refs: Array<string>;
  }>;
  categories: Record<string, string>;
  evidence: Array<Evidence>;
  people: Array<{ userId: string; name: string; position?: string | null }>;
  periods: Array<Period>;
}

type PendingConfirm =
  | { kind: 'discard-open-period'; targetPeriodId: string; periodType: PeriodType }
  | { kind: 'discard-change-view'; nextView: WorkspaceView }
  // Period-specific confirmations act on the period that was on screen when they opened.
  | { kind: 'replace-recipient'; item: Evidence; categoryName: string; periodId: string }
  | { kind: 'reject-draft'; periodId: string }
  | { kind: 'publish'; periodId: string }
  | { kind: 'reject-nomination'; id: string; periodId: string };

type ConfirmCopy = {
  title: string;
  description: string;
  confirmLabel: string;
  confirmVariant: 'destructive' | 'default';
};

function confirmCopy(pending: PendingConfirm): ConfirmCopy {
  switch (pending.kind) {
    case 'discard-open-period':
    case 'discard-change-view':
      return {
        title: 'Discard unsaved changes',
        description: 'Discard unsaved recognition draft changes?',
        confirmLabel: 'Discard',
        confirmVariant: 'destructive',
      };
    case 'replace-recipient':
      return {
        title: 'Replace recipient',
        description: `Replace the current ${pending.categoryName} recipient?`,
        confirmLabel: 'Replace',
        confirmVariant: 'destructive',
      };
    case 'reject-draft':
      return {
        title: 'Reject draft',
        description: 'Reject this recognition period draft?',
        confirmLabel: 'Reject',
        confirmVariant: 'destructive',
      };
    case 'publish':
      return {
        title: 'Publish recognition',
        description: 'Publish this approved recognition to Community Highlights now?',
        confirmLabel: 'Publish',
        confirmVariant: 'default',
      };
    case 'reject-nomination':
      return {
        title: 'Reject nomination',
        description: 'Reject this nomination evidence?',
        confirmLabel: 'Reject',
        confirmVariant: 'destructive',
      };
  }
}

const categoryOrder = ['impact_delivery', 'accountability_timeliness', 'collaboration_initiative'];

function formatDate(value: string) {
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(`${value.slice(0, 10)}T00:00:00Z`));
}

function formatDateTime(value?: string | null) {
  if (!value) return null;
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Asia/Manila',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

function statusTone(status: string) {
  if (status === 'published') return 'border-emerald-300 bg-emerald-50 text-emerald-800';
  if (status === 'approved') return 'border-blue-300 bg-blue-50 text-blue-800';
  if (status === 'rejected' || status === 'failed') return 'border-red-300 bg-red-50 text-red-800';
  return 'border-border bg-card text-foreground';
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Coordinates the server-confirmed workflow and its mutually exclusive views.
export function RecognitionAdminPage() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [view, setView] = useState<WorkspaceView>('weekly');
  const [selections, setSelections] = useState<Array<Selection>>([]);
  const [intro, setIntro] = useState('');
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dirty, setDirty] = useState(false);
  const [search, setSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [evidenceFilter, setEvidenceFilter] = useState('all');
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  // Keep the last confirmation's copy while the dialog animates closed and restores focus.
  const lastConfirm = useRef<PendingConfirm | null>(null);
  if (pendingConfirm) lastConfirm.current = pendingConfirm;
  const shownConfirm = pendingConfirm ?? lastConfirm.current;
  const loadSeq = useRef(0);
  const confirming = useRef(false);

  const load = useCallback(async (periodId?: string) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError('');
    try {
      const query = periodId ? `?periodId=${encodeURIComponent(periodId)}` : '';
      const response = await fetch(`/api/admin/recognition${query}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error);
      // A newer load superseded this one; never let a slow response replace the period on screen.
      if (seq !== loadSeq.current) return null;
      setWorkspace(payload);
      setIntro(payload.period.public_intro ?? '');
      setSelections(
        payload.selections.map((item: Workspace['selections'][number]) => ({
          recipientUserId: item.recipient_user_id,
          category: item.category,
          publicReason: item.public_reason,
          evidenceRefs: item.evidence_refs ?? [],
        }))
      );
      setDirty(false);
      return payload as Workspace;
    } catch (caught) {
      // A superseded load must not report its failure over the newer one.
      if (seq !== loadSeq.current) return null;
      setError(caught instanceof Error ? caught.message : 'Failed to load recognition workspace');
      return null;
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load().then((payload) => payload && setView(payload.period.period_type));
  }, [load]);

  // A period-specific confirmation is void once a different period is on screen.
  const shownPeriodId = workspace?.period.id;
  useEffect(() => {
    setPendingConfirm((current) =>
      current && 'periodId' in current && current.periodId !== shownPeriodId ? null : current
    );
  }, [shownPeriodId]);

  const personMap = useMemo(
    () => new Map(workspace?.people.map((person) => [person.userId, person]) ?? []),
    [workspace]
  );
  const selectedEvidenceIds = useMemo(
    () => new Set(selections.flatMap((selection) => selection.evidenceRefs)),
    [selections]
  );
  const sources = useMemo(
    () => Array.from(new Set(workspace?.evidence.map((item) => item.source) ?? [])).sort(),
    [workspace]
  );
  const filteredEvidence = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase();
    return (workspace?.evidence ?? []).filter((item) => {
      const matchesSearch =
        !normalizedSearch ||
        item.person?.name.toLowerCase().includes(normalizedSearch) ||
        item.summary.toLowerCase().includes(normalizedSearch);
      const matchesSource = sourceFilter === 'all' || item.source === sourceFilter;
      const matchesCategory = categoryFilter === 'all' || item.category === categoryFilter;
      const isSelected = selectedEvidenceIds.has(item.id);
      const matchesStatus =
        evidenceFilter === 'all' ||
        (evidenceFilter === 'pending' && item.nominationStatus === 'pending') ||
        (evidenceFilter === 'selected' && isSelected) ||
        (evidenceFilter === 'available' && !isSelected && item.nominationStatus !== 'pending');
      return matchesSearch && matchesSource && matchesCategory && matchesStatus;
    });
  }, [workspace, search, sourceFilter, categoryFilter, evidenceFilter, selectedEvidenceIds]);

  const activePeriods = useMemo(
    () =>
      view === 'history'
        ? []
        : (workspace?.periods.filter((period) => period.period_type === view) ?? []),
    [workspace, view]
  );
  const displayedPeriodMatchesView = view !== 'history' && workspace?.period.period_type === view;
  const pendingNominations =
    workspace?.evidence.filter((item) => item.nominationStatus === 'pending').length ?? 0;
  const locked =
    workspace?.period.status === 'approved' || workspace?.period.status === 'published';
  const published = workspace?.period.status === 'published';

  const performOpenPeriod = async (periodId: string, periodType: PeriodType) => {
    setView(periodType);
    setNotice('');
    await load(periodId);
  };

  // While a period loads (including after an accepted Discard), navigation stays disabled instead of
  // queueing: the outgoing draft is read-only and no second Discard prompt can open.
  const openPeriod = async (periodId: string, periodType: PeriodType) => {
    if (loading || confirming.current) return;
    if (dirty) {
      setPendingConfirm({ kind: 'discard-open-period', targetPeriodId: periodId, periodType });
      return;
    }
    await performOpenPeriod(periodId, periodType);
  };

  const performChangeView = async (nextView: WorkspaceView) => {
    setNotice('');
    setView(nextView);
    if (nextView === 'history' || !workspace) return;
    const latest = workspace.periods.find((period) => period.period_type === nextView);
    if (latest) await load(latest.id);
  };

  const changeView = async (nextView: WorkspaceView) => {
    if (nextView === view || loading || confirming.current) return;
    if (dirty) {
      setPendingConfirm({ kind: 'discard-change-view', nextView });
      return;
    }
    await performChangeView(nextView);
  };

  const applyEvidence = (item: Evidence) => {
    if (!workspace) return;
    if (workspace.period.period_type === 'monthly') {
      const existing = selections.find((selection) => selection.category === item.category);
      setSelections((current) => [
        ...current.filter((selection) => selection.category !== item.category),
        {
          recipientUserId: item.userId,
          category: item.category,
          publicReason:
            existing?.recipientUserId === item.userId ? existing.publicReason : item.summary,
          evidenceRefs:
            existing?.recipientUserId === item.userId
              ? Array.from(new Set([...existing.evidenceRefs, item.id]))
              : [item.id],
        },
      ]);
    } else {
      setSelections((current) => {
        const existing = current.find((selection) => selection.recipientUserId === item.userId);
        if (!existing)
          return [
            ...current,
            {
              recipientUserId: item.userId,
              category: null,
              publicReason: item.summary,
              evidenceRefs: [item.id],
            },
          ];
        return current.map((selection) =>
          selection.recipientUserId === item.userId
            ? {
                ...selection,
                evidenceRefs: Array.from(new Set([...selection.evidenceRefs, item.id])),
              }
            : selection
        );
      });
    }
    setDirty(true);
  };

  const addEvidence = (item: Evidence) => {
    if (!workspace || loading || locked || item.nominationStatus === 'pending') return;
    if (workspace.period.period_type === 'monthly') {
      const existing = selections.find((selection) => selection.category === item.category);
      if (existing && existing.recipientUserId !== item.userId) {
        const categoryName = workspace.categories[item.category] ?? item.category;
        setPendingConfirm({
          kind: 'replace-recipient',
          item,
          categoryName,
          periodId: workspace.period.id,
        });
        return;
      }
    }
    applyEvidence(item);
  };

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keeps the three auditable server-confirmed transitions in one request path.
  const performSave = async (action: 'save' | 'approve' | 'reject', periodId: string) => {
    if (!workspace || workspace.period.id !== periodId) return;
    setBusy(action);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/admin/recognition', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          periodId,
          action,
          publicIntro: intro,
          selections,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error);
      await load(periodId);
      setNotice(
        action === 'approve'
          ? 'Draft approved. It is now locked and ready for publication.'
          : action === 'reject'
            ? 'Draft rejected.'
            : workspace.period.status === 'approved'
              ? 'Draft reopened for editing.'
              : 'Draft saved.'
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Update failed');
    } finally {
      setBusy('');
    }
  };

  const save = async (action: 'save' | 'approve' | 'reject') => {
    if (!workspace || loading) return;
    if (action === 'reject') {
      setPendingConfirm({ kind: 'reject-draft', periodId: workspace.period.id });
      return;
    }
    await performSave(action, workspace.period.id);
  };

  const performPublish = async (periodId: string) => {
    if (!workspace || workspace.period.id !== periodId) return;
    setBusy('publish');
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/admin/recognition/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodId }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error);
      await load(periodId);
      setNotice('Recognition published to Community Highlights.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Publication failed');
    } finally {
      setBusy('');
    }
  };

  const publish = () => {
    if (!workspace || loading) return;
    setPendingConfirm({ kind: 'publish', periodId: workspace.period.id });
  };

  const performReviewNomination = async (
    id: string,
    status: 'approved' | 'rejected',
    periodId: string | undefined
  ) => {
    if (periodId && workspace?.period.id !== periodId) return;
    setBusy(id);
    setError('');
    setNotice('');
    try {
      const response = await fetch(
        `/api/admin/recognition/nominations/${id.slice('nomination:'.length)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status }),
        }
      );
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error);
      await load(periodId);
      setNotice(`Nomination ${status}.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Nomination review failed');
    } finally {
      setBusy('');
    }
  };

  const reviewNomination = async (id: string, status: 'approved' | 'rejected') => {
    if (loading) return;
    if (status === 'rejected' && workspace) {
      setPendingConfirm({ kind: 'reject-nomination', id, periodId: workspace.period.id });
      return;
    }
    await performReviewNomination(id, status, workspace?.period.id);
  };

  const runPendingConfirm = async () => {
    const pending = pendingConfirm;
    if (!pending || confirming.current) return;
    if ('periodId' in pending && pending.periodId !== workspace?.period.id) {
      setPendingConfirm(null);
      return;
    }
    confirming.current = true;
    // Instant or client-side outcomes close the dialog first so it cannot be confirmed twice or
    // dismissed while their load runs. Server-confirmed writes keep it open (disabled) until done.
    const serverWrite =
      pending.kind === 'reject-draft' ||
      pending.kind === 'publish' ||
      pending.kind === 'reject-nomination';
    if (!serverWrite) setPendingConfirm(null);
    try {
      switch (pending.kind) {
        case 'discard-open-period':
          await performOpenPeriod(pending.targetPeriodId, pending.periodType);
          break;
        case 'discard-change-view':
          await performChangeView(pending.nextView);
          break;
        case 'replace-recipient':
          applyEvidence(pending.item);
          break;
        case 'reject-draft':
          await performSave('reject', pending.periodId);
          break;
        case 'publish':
          await performPublish(pending.periodId);
          break;
        case 'reject-nomination':
          await performReviewNomination(pending.id, 'rejected', pending.periodId);
          break;
      }
    } finally {
      confirming.current = false;
      // Close only the confirmation this run accepted, never a newer one.
      setPendingConfirm((current) => (current === pending ? null : current));
    }
  };

  const preview = useMemo(() => {
    if (!workspace) return '';
    const heading =
      workspace.period.period_type === 'monthly'
        ? '🏆 Monthly Community Awards'
        : '🌟 Weekly Community Wins';
    const lines = [
      heading,
      `${workspace.period.period_start} to ${workspace.period.period_end}`,
      '',
      intro,
      '',
    ];
    for (const selection of selections) {
      const category = selection.category
        ? `${workspace.categories[selection.category] ?? selection.category} — `
        : '';
      lines.push(
        `${category}${personMap.get(selection.recipientUserId)?.name ?? 'Team member'}`,
        selection.publicReason,
        ''
      );
    }
    return lines.join('\n').trim();
  }, [workspace, intro, selections, personMap]);

  if (!workspace)
    return (
      <div className="p-6 text-sm text-muted-foreground">
        {error || 'Loading recognition workspace…'}
      </div>
    );

  const monthlyMissing = categoryOrder.filter(
    (category) => !selections.some((selection) => selection.category === category)
  ).length;

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <PageTitle>Recognition Review</PageTitle>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Review positive evidence, prepare public wording, and control what reaches Community
            Highlights.
          </p>
        </div>
        {displayedPeriodMatchesView && (
          <Badge
            variant="outline"
            className={`rounded-full border px-3 py-1 text-sm font-medium capitalize ${statusTone(workspace.period.status)}`}
          >
            {workspace.period.status}
          </Badge>
        )}
      </header>

      <Tabs value={view} onValueChange={(value) => changeView(value as WorkspaceView)}>
        <TabsList className="h-auto w-full justify-start gap-5 overflow-x-auto rounded-none border-b bg-transparent p-0 text-muted-foreground">
          {(['weekly', 'monthly', 'history'] as Array<WorkspaceView>).map((item) => (
            <TabsTrigger
              key={item}
              value={item}
              disabled={loading}
              className="whitespace-nowrap rounded-none border-b-2 border-transparent px-3 py-3 capitalize data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:text-primary data-[state=active]:shadow-none"
            >
              {item === 'weekly'
                ? 'Weekly Wins'
                : item === 'monthly'
                  ? 'Monthly Awards'
                  : 'History'}
              {item === 'monthly' &&
              monthlyMissing > 0 &&
              workspace.period.period_type === 'monthly'
                ? ` · ${monthlyMissing} missing`
                : ''}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950/30 dark:text-red-200"
        >
          {error}
        </div>
      )}
      {notice && (
        <output className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200">
          {notice}
        </output>
      )}

      {view === 'history' ? (
        <HistoryTable periods={workspace.periods} disabled={loading} onOpen={openPeriod} />
      ) : !displayedPeriodMatchesView ? (
        <section className="rounded-xl border border-dashed p-8 text-center">
          <h2 className="font-semibold">
            No {view === 'monthly' ? 'monthly awards' : 'weekly wins'} period yet
          </h2>
          <p className="mx-auto mt-2 max-w-xl text-sm text-muted-foreground">
            {view === 'monthly'
              ? 'Monthly Awards open on the first Monday after a calendar month closes. The latest period will appear here automatically.'
              : 'The next weekly review period will appear after its Monday generation.'}
          </p>
        </section>
      ) : (
        <>
          <PeriodSummary
            workspace={workspace}
            activePeriods={activePeriods}
            view={view}
            selections={selections}
            pendingNominations={pendingNominations}
            published={published}
            disabled={loading}
            onOpen={openPeriod}
          />
          {workspace.period.last_error && (
            <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">
              Last publication error: {workspace.period.last_error}
            </div>
          )}
          <div
            className={`grid gap-6 xl:grid-cols-[minmax(0,1fr)_420px] ${loading ? 'opacity-70' : ''}`}
          >
            <EvidencePool
              workspace={workspace}
              evidence={filteredEvidence}
              selections={selections}
              selectedEvidenceIds={selectedEvidenceIds}
              sources={sources}
              search={search}
              sourceFilter={sourceFilter}
              categoryFilter={categoryFilter}
              evidenceFilter={evidenceFilter}
              busy={busy || (loading ? 'loading' : '')}
              locked={locked}
              onSearch={setSearch}
              onSourceFilter={setSourceFilter}
              onCategoryFilter={setCategoryFilter}
              onEvidenceFilter={setEvidenceFilter}
              onAdd={addEvidence}
              onReviewNomination={reviewNomination}
            />
            <DraftPanel
              workspace={workspace}
              selections={selections}
              intro={intro}
              preview={preview}
              personMap={personMap}
              busy={busy || (loading ? 'loading' : '')}
              dirty={dirty}
              locked={locked}
              onIntro={(value) => {
                if (loading) return;
                setIntro(value);
                setDirty(true);
              }}
              onSelections={(value) => {
                if (loading) return;
                setSelections(value);
                setDirty(true);
              }}
              onSave={save}
              onPublish={publish}
            />
          </div>
        </>
      )}
      {shownConfirm ? (
        <ConfirmActionDialog
          open={pendingConfirm !== null}
          onOpenChange={(open) => {
            if (!open) setPendingConfirm(null);
          }}
          {...confirmCopy(shownConfirm)}
          isPending={busy !== ''}
          onConfirm={() => void runPendingConfirm()}
        />
      ) : null}
    </div>
  );
}

function HistoryTable({
  periods,
  disabled,
  onOpen,
}: {
  periods: Array<Period>;
  disabled: boolean;
  onOpen: (id: string, type: PeriodType) => void;
}) {
  return (
    <section className="space-y-3">
      <div>
        <h2 className="font-semibold">Recognition history</h2>
        <p className="text-sm text-muted-foreground">
          Open any period to review its recipients, evidence, approval, and publication state.
        </p>
      </div>
      <div className="rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Type</TableHead>
              <TableHead>Period</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Published</TableHead>
              <TableHead className="text-right">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {periods.map((period) => (
              <TableRow key={period.id}>
                <TableCell className="capitalize">{period.period_type}</TableCell>
                <TableCell>
                  {formatDate(period.period_start)} – {formatDate(period.period_end)}
                </TableCell>
                <TableCell className="capitalize">{period.status}</TableCell>
                <TableCell>{formatDateTime(period.published_at) ?? '—'}</TableCell>
                <TableCell className="text-right">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={disabled}
                    onClick={() => onOpen(period.id, period.period_type)}
                  >
                    Open
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

function PeriodSummary({
  workspace,
  activePeriods,
  view,
  selections,
  pendingNominations,
  published,
  disabled,
  onOpen,
}: {
  workspace: Workspace;
  activePeriods: Array<Period>;
  view: PeriodType;
  selections: Array<Selection>;
  pendingNominations: number;
  published: boolean;
  disabled: boolean;
  onOpen: (id: string, type: PeriodType) => void;
}) {
  return (
    <section className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2 xl:grid-cols-5">
      <div className="sm:col-span-2 xl:col-span-1">
        <label htmlFor="recognition-period" className="text-xs font-medium text-muted-foreground">
          Review period
        </label>
        <Select
          value={workspace.period.id}
          onValueChange={(value) => onOpen(value, view)}
          disabled={disabled}
        >
          <SelectTrigger id="recognition-period" className="mt-1 bg-background">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {activePeriods.map((period) => (
              <SelectItem key={period.id} value={period.id}>
                {formatDate(period.period_start)} – {formatDate(period.period_end)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <SummaryValue label="Evidence" value={workspace.evidence.length} />
      <SummaryValue label="Pending nominations" value={pendingNominations} />
      <SummaryValue label="Selected recipients" value={selections.length} />
      <div>
        <p className="text-xs font-medium text-muted-foreground">Publication</p>
        <p className="mt-1 text-sm font-medium">
          {published ? formatDateTime(workspace.period.published_at) : 'Monday · 4:30 PM Manila'}
        </p>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1 border-t pt-3 text-xs text-muted-foreground sm:col-span-2 xl:col-span-5">
        <span>
          Evidence window: {formatDate(workspace.period.period_start)} –{' '}
          {formatDate(workspace.period.period_end)}
        </span>
        {workspace.period.reviewed_at && (
          <span>Reviewed: {formatDateTime(workspace.period.reviewed_at)}</span>
        )}
        {workspace.period.telegram_message_id && (
          <span>Telegram message ID: {workspace.period.telegram_message_id}</span>
        )}
      </div>
    </section>
  );
}

function SummaryValue({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold">{value}</p>
    </div>
  );
}

function EvidencePool({
  workspace,
  evidence,
  selections,
  selectedEvidenceIds,
  sources,
  search,
  sourceFilter,
  categoryFilter,
  evidenceFilter,
  busy,
  locked,
  onSearch,
  onSourceFilter,
  onCategoryFilter,
  onEvidenceFilter,
  onAdd,
  onReviewNomination,
}: {
  workspace: Workspace;
  evidence: Array<Evidence>;
  selections: Array<Selection>;
  selectedEvidenceIds: Set<string>;
  sources: Array<string>;
  search: string;
  sourceFilter: string;
  categoryFilter: string;
  evidenceFilter: string;
  busy: string;
  locked: boolean;
  onSearch: (value: string) => void;
  onSourceFilter: (value: string) => void;
  onCategoryFilter: (value: string) => void;
  onEvidenceFilter: (value: string) => void;
  onAdd: (item: Evidence) => void;
  onReviewNomination: (id: string, status: 'approved' | 'rejected') => void;
}) {
  const activeFilterCount =
    Number(Boolean(search)) +
    Number(sourceFilter !== 'all') +
    Number(categoryFilter !== 'all') +
    Number(evidenceFilter !== 'all');
  return (
    <section className="min-w-0 space-y-3">
      <div>
        <h2 className="font-semibold">Evidence pool</h2>
        <p className="text-sm text-muted-foreground">
          Positive evidence only. HR remains responsible for context, complexity, and fairness.
        </p>
      </div>
      <div className="rounded-xl border bg-muted/20">
        <div className="flex flex-wrap items-center gap-2 border-b bg-card p-3">
          <FilterSearchInput
            value={search}
            onChange={onSearch}
            placeholder="Search employee or evidence"
            className="min-w-[220px] flex-1 sm:w-auto"
          />
          <FilterSelect
            label="Source"
            value={sourceFilter}
            onValueChange={onSourceFilter}
            options={sources.map((source) => ({ value: source, label: source }))}
          />
          <FilterSelect
            label="Category"
            value={categoryFilter}
            onValueChange={onCategoryFilter}
            options={categoryOrder.map((category) => ({
              value: category,
              label: workspace.categories[category] ?? category,
            }))}
          />
          <FilterSelect
            label="Status"
            value={evidenceFilter}
            onValueChange={onEvidenceFilter}
            options={[
              { value: 'available', label: 'Available' },
              { value: 'selected', label: 'Added to draft' },
              { value: 'pending', label: 'Pending nominations' },
            ]}
          />
          <ClearFiltersButton
            count={activeFilterCount}
            onClear={() => {
              onSearch('');
              onSourceFilter('all');
              onCategoryFilter('all');
              onEvidenceFilter('all');
            }}
          />
        </div>
        <div className="border-b px-3 py-2 text-xs text-muted-foreground">
          Showing {evidence.length} of {workspace.evidence.length} evidence items
        </div>
        <div
          data-testid="evidence-scroll-region"
          className="space-y-3 p-3 xl:max-h-[calc(100vh-23rem)] xl:overflow-y-auto"
        >
          {evidence.length ? (
            evidence.map((item) => {
              const isSelected = selectedEvidenceIds.has(item.id);
              const categorySelection = selections.find(
                (selection) => selection.category === item.category
              );
              const willReplace =
                workspace.period.period_type === 'monthly' &&
                categorySelection &&
                categorySelection.recipientUserId !== item.userId;
              return (
                <article key={item.id} className="rounded-xl border bg-card p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{item.person?.name ?? 'Unknown team member'}</strong>
                    <Pill>{item.source}</Pill>
                    <Pill>{workspace.categories[item.category] ?? item.category}</Pill>
                    {item.nominationStatus && <Pill>{item.nominationStatus}</Pill>}
                    {item.recentlyRecognized && (
                      <Badge variant="warning">Recently recognized</Badge>
                    )}
                    {isSelected && <Badge variant="success">Added to draft</Badge>}
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">{item.summary}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                    {item.occurredAt && <span>{formatDate(item.occurredAt)}</span>}
                    {item.evidenceUrl && (
                      <a
                        href={item.evidenceUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="font-medium text-primary underline-offset-4 hover:underline"
                      >
                        Open supporting evidence
                      </a>
                    )}
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {item.source === 'Nomination' && item.nominationStatus === 'pending' && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!!busy || locked}
                          onClick={() => onReviewNomination(item.id, 'approved')}
                        >
                          Approve evidence
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={!!busy || locked}
                          onClick={() => onReviewNomination(item.id, 'rejected')}
                        >
                          Reject evidence
                        </Button>
                      </>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={
                        locked || !!busy || isSelected || item.nominationStatus === 'pending'
                      }
                      onClick={() => onAdd(item)}
                    >
                      {isSelected
                        ? 'Added to draft'
                        : willReplace
                          ? 'Replace category recipient'
                          : 'Add to draft'}
                    </Button>
                  </div>
                </article>
              );
            })
          ) : (
            <div className="rounded-xl border border-dashed bg-card p-8 text-center text-sm text-muted-foreground">
              No evidence matches these filters.
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function Pill({ children }: { children: ReactNode }) {
  return (
    <Badge variant="secondary" className="capitalize">
      {children}
    </Badge>
  );
}

function DraftPanel({
  workspace,
  selections,
  intro,
  preview,
  personMap,
  busy,
  dirty,
  locked,
  onIntro,
  onSelections,
  onSave,
  onPublish,
}: {
  workspace: Workspace;
  selections: Array<Selection>;
  intro: string;
  preview: string;
  personMap: Map<string, { userId: string; name: string; position?: string | null }>;
  busy: string;
  dirty: boolean;
  locked: boolean;
  onIntro: (value: string) => void;
  onSelections: (value: Array<Selection>) => void;
  onSave: (action: 'save' | 'approve' | 'reject') => void;
  onPublish: () => void;
}) {
  const rows =
    workspace.period.period_type === 'monthly'
      ? categoryOrder.map((category) => ({
          category,
          selection: selections.find((item) => item.category === category) ?? null,
        }))
      : selections.map((selection) => ({ category: null, selection }));
  return (
    <aside className="h-fit space-y-4 rounded-xl border bg-card p-5 shadow-sm xl:sticky xl:top-20">
      <div>
        <h2 className="font-semibold">Public draft</h2>
        <p className="text-sm text-muted-foreground">
          Only the approved copy below will be sent to Telegram.
        </p>
      </div>
      {workspace.period.status === 'approved' && (
        <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
          This approved draft is locked. Reopen it before making changes.
        </div>
      )}
      <label htmlFor="recognition-introduction" className="block text-sm font-medium">
        Introduction
        <Textarea
          id="recognition-introduction"
          disabled={locked || !!busy}
          rows={3}
          maxLength={1000}
          value={intro}
          onChange={(event) => onIntro(event.target.value)}
          className="mt-1 min-h-24"
        />
      </label>
      <div className="space-y-3">
        {rows.map(({ category, selection }, rowIndex) => {
          if (!selection && category)
            return (
              <div key={category} className="rounded-lg border border-dashed p-3">
                <p className="text-sm font-medium">{workspace.categories[category]}</p>
                <p className="mt-1 text-sm text-muted-foreground">No recipient selected.</p>
              </div>
            );
          if (!selection) return null;
          const selectionIndex = selections.indexOf(selection);
          return (
            <div
              key={`${selection.category}-${selection.recipientUserId}-${rowIndex}`}
              className="rounded-lg border p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <strong className="text-sm">
                    {personMap.get(selection.recipientUserId)?.name ?? 'Team member'}
                  </strong>
                  {selection.category && (
                    <p className="text-xs text-muted-foreground">
                      {workspace.categories[selection.category]}
                    </p>
                  )}
                  <p className="mt-1 text-xs text-muted-foreground">
                    {selection.evidenceRefs.length} evidence item
                    {selection.evidenceRefs.length === 1 ? '' : 's'}
                  </p>
                </div>
                {!locked && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={!!busy}
                    onClick={() =>
                      onSelections(
                        selections.filter((_, itemIndex) => itemIndex !== selectionIndex)
                      )
                    }
                    className="text-xs text-red-600"
                  >
                    Remove
                  </Button>
                )}
              </div>
              <Textarea
                disabled={locked || !!busy}
                rows={4}
                maxLength={1000}
                value={selection.publicReason}
                onChange={(event) =>
                  onSelections(
                    selections.map((item, itemIndex) =>
                      itemIndex === selectionIndex
                        ? { ...item, publicReason: event.target.value }
                        : item
                    )
                  )
                }
                className="mt-2"
              />
            </div>
          );
        })}
        {!selections.length && workspace.period.period_type === 'weekly' && (
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
            Choose evidence to build the draft. Weekly wins have no fixed recipient count.
          </p>
        )}
      </div>
      <details className="rounded-lg border">
        <summary className="cursor-pointer px-3 py-2 text-sm font-medium">
          Preview Telegram message
        </summary>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap border-t bg-muted/30 p-3 font-sans text-xs">
          {preview || 'The Telegram preview will appear as recipients are selected.'}
        </pre>
      </details>
      <div className="flex flex-wrap gap-2 border-t pt-4">
        {!locked && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!!busy || !dirty}
              onClick={() => onSave('save')}
            >
              Save draft
            </Button>
            <Button type="button" size="sm" disabled={!!busy} onClick={() => onSave('approve')}>
              Approve
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={!!busy}
              onClick={() => onSave('reject')}
            >
              Reject
            </Button>
          </>
        )}
        {workspace.period.status === 'approved' && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!!busy}
              onClick={() => onSave('save')}
            >
              Reopen draft
            </Button>
            <Button type="button" variant="success" size="sm" disabled={!!busy} onClick={onPublish}>
              Publish to Community Highlights
            </Button>
          </>
        )}
      </div>
    </aside>
  );
}
