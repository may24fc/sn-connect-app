'use client';

import { FilterDateInput, FilterSearchInput, FilterSelect } from '@/components/data-display/FilterControls';
import { getErrorMessage } from '@/lib/api-error';
import { downloadFromApi } from '@/lib/download';
import {
  type Commitment,
  commitmentDueDate,
  formatDueDate,
  getCommitmentStatus,
  toCommitments,
} from '@/lib/performance/five-percent-commitments';
import { monthlySelfEvaluationDepartmentRoleOptions } from '@/lib/schemas/performance.schema';
import { EvaluationSummaryView } from './EvaluationSummaryView';
import { FivePercentSummaryEmailButton } from './FivePercentSummaryEmailButton';
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useToast,
} from '@hr-portal/ui';
import { useEffect, useMemo, useState } from 'react';
import { useEvaluationSummary } from './useEvaluationSummary';
import { Download, MessagesSquare, Sparkles } from 'lucide-react';
import dynamic from 'next/dynamic';
import {
  type FivePercentReflectionAdminListEntry,
  type FivePercentReflectionDetailField,
  type FivePercentReflectionRecord,
  fivePercentReflectionDetailSections,
  getFivePercentAverageRank,
} from './fivePercentReflectionDetailConfig';

const ReflectionInsightsPanel = dynamic(
  () => import('./insights/ReflectionInsightsPanel').then((module) => module.ReflectionInsightsPanel),
  { ssr: false }
);

type AdminListResponse = {
  data?: FivePercentReflectionAdminListEntry[];
  error?: string;
};

function initials(name: string): string {
  return name
    .split(' ')
    .map((segment) => segment[0] ?? '')
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

function getCurrentMonthKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function formatMonthKey(monthKey: string): string {
  const [year, month] = monthKey.split('-').map(Number);
  return new Date(year || new Date().getFullYear(), (month || 1) - 1, 1).toLocaleDateString(
    'en-US',
    {
      month: 'long',
      year: 'numeric',
    }
  );
}

function formatDateTime(value: string): string {
  return new Date(value).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function renderDetailField(
  field: FivePercentReflectionDetailField,
  record: FivePercentReflectionRecord
) {
  const value = field.value(record);
  const valueClassName = field.emphasizeValue
    ? 'mt-2 text-3xl font-semibold tracking-tight text-foreground'
    : field.preserveWhitespace
      ? 'mt-1 whitespace-pre-wrap text-sm text-muted-foreground'
      : 'mt-1 text-sm text-muted-foreground';

  const commitment = field.commitmentArea
    ? toCommitments(record).find((item) => item.area === field.commitmentArea)
    : undefined;

  return (
    <div key={field.label} className={field.fullWidth ? 'md:col-span-2' : undefined}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium text-foreground">{field.label}</p>
        {commitment ? <CommitmentStatusBadge monthKey={record.month_key} commitment={commitment} /> : null}
      </div>
      <p className={valueClassName}>{value}</p>
      {commitment?.archivedAt && commitment.reason ? (
        <p className="mt-2 whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-sm">
          <span className="font-medium">Reason not done: </span>
          {commitment.reason}
        </p>
      ) : null}
    </div>
  );
}

function shortDate(value: string): string {
  return new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function CommitmentStatusBadge({ monthKey, commitment }: { monthKey: string; commitment: Commitment }) {
  const status = getCommitmentStatus(monthKey, commitment, new Date());
  if (status === 'done') return <Badge variant="success">Done {shortDate(commitment.completedAt ?? '')}</Badge>;
  if (status === 'done_late') {
    return <Badge variant="warning">Done late {shortDate(commitment.completedAt ?? '')}</Badge>;
  }
  if (status === 'not_done') return <Badge variant="secondary">Not done</Badge>;
  if (status === 'overdue') return <Badge variant="error">Overdue</Badge>;
  return <Badge variant="secondary">Open · due {formatDueDate(commitmentDueDate(monthKey))}</Badge>;
}

function CommitmentProgressBadge({ record }: { record: FivePercentReflectionRecord }) {
  const now = new Date();
  const statuses = toCommitments(record).map((commitment) =>
    getCommitmentStatus(record.month_key, commitment, now)
  );
  const done = statuses.filter((status) => status === 'done' || status === 'done_late').length;
  const overdue = statuses.filter((status) => status === 'overdue').length;
  const notDone = statuses.filter((status) => status === 'not_done').length;
  return (
    <div className="flex flex-wrap gap-1">
      <Badge variant={done === statuses.length ? 'success' : done === 0 ? 'secondary' : 'warning'}>
        {done} / {statuses.length} done
      </Badge>
      {overdue > 0 ? <Badge variant="error">{overdue} overdue</Badge> : null}
      {notDone > 0 ? <Badge variant="secondary">{notDone} not done</Badge> : null}
    </div>
  );
}

export function FivePercentReflectionAdminReview() {
  const { addToast } = useToast();
  const [monthKey, setMonthKey] = useState(getCurrentMonthKey());
  const [departmentRole, setDepartmentRole] = useState('all');
  const [search, setSearch] = useState('');
  const [records, setRecords] = useState<FivePercentReflectionAdminListEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [insightsOpen, setInsightsOpen] = useState(false);
  // Load the panel chunk on first open, then keep it mounted to preserve its state.
  const [hasOpenedInsights, setHasOpenedInsights] = useState(false);

  useEffect(() => {
    let active = true;

    async function loadRecords() {
      setLoading(true);
      try {
        const params = new URLSearchParams({ scope: 'admin', monthKey });
        if (departmentRole !== 'all') {
          params.set('departmentRole', departmentRole);
        }
        if (search.trim()) {
          params.set('search', search.trim());
        }

        const response = await fetch(
          `/api/performance/five-percent-reflections?${params.toString()}`,
          {
            credentials: 'include',
          }
        );
        const payload = (await response.json()) as AdminListResponse;
        if (!response.ok || !payload.data) {
          throw new Error(payload.error || 'Failed to load 5% reflections');
        }

        const nextRecords = payload.data;

        if (!active) return;
        setRecords(nextRecords);
        setSelectedId((current) => {
          if (current && nextRecords.some((record) => record.id === current)) {
            return current;
          }
          return nextRecords[0]?.id ?? null;
        });
      } catch (error) {
        if (!active) return;
        addToast({
          title: 'Unable to load 5% reflections',
          description: error instanceof Error ? error.message : 'Please try again.',
          variant: 'error',
        });
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    loadRecords();

    return () => {
      active = false;
    };
  }, [addToast, departmentRole, monthKey, search]);

  const selectedEntry = useMemo(
    () => records.find((record) => record.id === selectedId) ?? null,
    [records, selectedId]
  );
  const selectedRecord = selectedEntry?.submission ?? null;
  const submittedCount = useMemo(
    () => records.filter((record) => record.submission_status === 'submitted').length,
    [records]
  );
  const commitmentTotals = useMemo(
    () =>
      records.reduce(
        (totals, record) => {
          if (!record.submission) return totals;
          const commitments = toCommitments(record.submission);
          const done = commitments.filter((commitment) => commitment.completedAt).length;
          return { done: totals.done + done, total: totals.total + commitments.length };
        },
        { done: 0, total: 0 }
      ),
    [records]
  );
  const [isDownloadingReport, setIsDownloadingReport] = useState(false);

  const downloadCommitmentReport = async () => {
    setIsDownloadingReport(true);
    try {
      await downloadFromApi(
        `/api/performance/five-percent-reflections/commitments/report?${new URLSearchParams({ monthKey })}`,
        `5-percent-commitments-${monthKey}.pdf`
      );
    } catch (error) {
      addToast({
        title: 'Could not download the commitment report',
        description: getErrorMessage(error, 'Please try again.'),
        variant: 'error',
      });
    } finally {
      setIsDownloadingReport(false);
    }
  };
  const summaryState = useEvaluationSummary({
    evaluationKind: 'five_percent',
    periodKey: monthKey,
    onError: (title, description) => {
      addToast({
        title,
        description,
        variant: 'error',
      });
    },
  });

  if (loading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>5% Reflection Review</CardTitle>
          <CardDescription>
            Review monthly 5% reflections across work, family, personal context, and the deeper
            decision-making topics each teammate wants to explore next.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <FilterDateInput type="month" label="Month" value={monthKey} onChange={setMonthKey} isScope />
            <FilterSelect
              label="Department / role"
              value={departmentRole}
              onValueChange={setDepartmentRole}
              options={monthlySelfEvaluationDepartmentRoleOptions.map((option) => ({ value: option, label: option }))}
            />
            <FilterSearchInput value={search} onChange={setSearch} placeholder="Search by full name" />
          </div>
          <div className="flex flex-wrap items-start gap-2">
            <Button
              onClick={summaryState.isViewingSummary ? summaryState.hideSummary : summaryState.handlePrimaryAction}
              disabled={
                summaryState.isGenerating || (!summaryState.hasSummary && submittedCount === 0)
              }
            >
              {summaryState.isViewingSummary ? (
                'Back to Details'
              ) : (
                <>
                  <Sparkles className="h-4 w-4" />
                  {summaryState.primaryActionLabel}
                </>
              )}
            </Button>
            {summaryState.hasSummary ? (
              <Button
                variant="outline"
                onClick={summaryState.regenerateSummary}
                disabled={summaryState.isGenerating}
              >
                {summaryState.isGenerating ? 'Regenerating...' : 'Regenerate Summary'}
              </Button>
            ) : null}
            <Button
              variant="outline"
              onClick={() => {
                setHasOpenedInsights(true);
                setInsightsOpen(true);
              }}
            >
              <MessagesSquare className="h-4 w-4" />
              Ask AI
            </Button>
            <FivePercentSummaryEmailButton
              monthKey={monthKey}
              monthLabel={formatMonthKey(monthKey)}
            />
            <Button
              variant="outline"
              onClick={() => void downloadCommitmentReport()}
              disabled={isDownloadingReport}
            >
              <Download className="h-4 w-4" />
              {isDownloadingReport ? 'Preparing report...' : 'Commitment report'}
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader>
            <CardTitle>Submissions</CardTitle>
            <CardDescription>
              {records.length} teammate{records.length === 1 ? '' : 's'} listed, {submittedCount}{' '}
              submitted for {formatMonthKey(monthKey)}.
              {commitmentTotals.total > 0
                ? ` ${commitmentTotals.done} of ${commitmentTotals.total} commitments done.`
                : ''}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Teammate</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Avg Rank</TableHead>
                  <TableHead>Commitments</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Last edit</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {records.map((record) => (
                  <TableRow
                    key={record.id}
                    className="cursor-pointer"
                    data-state={record.id === selectedId ? 'selected' : undefined}
                    onClick={() => setSelectedId(record.id)}
                  >
                    <TableCell>
                      <div className="flex items-center gap-3">
                        <Avatar className="h-9 w-9">
                          <AvatarImage
                            src={record.avatar_url ?? undefined}
                            alt={record.full_name}
                          />
                          <AvatarFallback>{initials(record.full_name)}</AvatarFallback>
                        </Avatar>
                        <div>
                          <p className="font-medium text-foreground">{record.full_name}</p>
                          <p className="text-xs text-muted-foreground">
                            {record.submitted_at
                              ? new Date(record.submitted_at).toLocaleDateString('en-US', {
                                  month: 'short',
                                  day: 'numeric',
                                })
                              : 'Not submitted'}
                          </p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>{record.department_role}</TableCell>
                    <TableCell>
                      {record.average_rank ? `${record.average_rank} / 10` : '-'}
                    </TableCell>
                    <TableCell>
                      {record.submission ? (
                        <CommitmentProgressBadge record={record.submission} />
                      ) : (
                        '-'
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={record.submission_status === 'submitted' ? 'success' : 'secondary'}
                      >
                        {record.submission_status === 'submitted' ? 'Submitted' : 'Pending'}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {record.submission_status !== 'submitted' ? (
                        '—'
                      ) : record.last_employee_edit_at ? (
                        <div className="space-y-1">
                          <Badge variant="secondary">Edited</Badge>
                          <p className="text-xs text-muted-foreground">
                            {formatDateTime(record.last_employee_edit_at)}
                          </p>
                        </div>
                      ) : (
                        <span className="text-sm text-muted-foreground">Original</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <CardTitle>
                  {summaryState.isViewingSummary ? '5% Reflection Summary' : 'Reflection detail'}
                </CardTitle>
                <CardDescription>
                  {summaryState.isViewingSummary
                    ? `Executive summary for ${formatMonthKey(monthKey)}.`
                    : selectedEntry
                      ? `${selectedEntry.full_name} • ${selectedEntry.department_role} • ${formatMonthKey(monthKey)}`
                      : 'Choose a teammate to review their reflection.'}
                </CardDescription>
              </div>
            </div>
            {!summaryState.isViewingSummary && selectedEntry ? (
              <div className="flex flex-wrap gap-2">
                <Badge
                  variant={selectedEntry.submission_status === 'submitted' ? 'success' : 'secondary'}
                >
                  {selectedEntry.submission_status === 'submitted' ? 'Submitted' : 'Pending'}
                </Badge>
                {selectedEntry.submission_status === 'submitted' ? (
                  selectedEntry.last_employee_edit_at ? (
                    <Badge variant="secondary">
                      Edited {formatDateTime(selectedEntry.last_employee_edit_at)}
                    </Badge>
                  ) : (
                    <Badge variant="secondary">Original submission</Badge>
                  )
                ) : null}
              </div>
            ) : null}
          </CardHeader>
          <CardContent className="space-y-6">
            {summaryState.isViewingSummary && summaryState.summary ? (
              <EvaluationSummaryView
                title="5% Reflection"
                periodLabel={formatMonthKey(monthKey)}
                summaryMarkdown={summaryState.summary.summaryMarkdown}
                totalSubmissionsAnalyzed={summaryState.summary.totalSubmissionsAnalyzed}
                generatedAt={summaryState.summary.generatedAt}
                isStale={summaryState.summary.isStale}
              />
            ) : !selectedEntry ? (
              <p className="text-sm text-muted-foreground">No reflection selected.</p>
            ) : !selectedRecord ? (
              <p className="text-sm text-muted-foreground">
                {selectedEntry.full_name} has not submitted a 5% reflection for{' '}
                {formatMonthKey(monthKey)} yet.
              </p>
            ) : (
              <>
                <div className="rounded-xl border border-border bg-muted/30 p-4">
                  <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
                    Average Rank
                  </p>
                  <p className="mt-2 text-3xl font-semibold tracking-tight text-foreground">
                    {getFivePercentAverageRank(selectedRecord)} / 10
                  </p>
                </div>

                {fivePercentReflectionDetailSections.map((section) => (
                  <Card key={section.title}>
                    <CardHeader>
                      <CardTitle className="text-base">{section.title}</CardTitle>
                      <CardDescription>{section.description}</CardDescription>
                    </CardHeader>
                    <CardContent className="grid gap-4 md:grid-cols-2">
                      {section.fields.map((field) => renderDetailField(field, selectedRecord))}
                    </CardContent>
                  </Card>
                ))}
              </>
            )}
          </CardContent>
        </Card>
      </div>
      {hasOpenedInsights ? (
        <ReflectionInsightsPanel
          open={insightsOpen}
          onOpenChange={setInsightsOpen}
          monthKey={monthKey}
        />
      ) : null}
    </div>
  );
}
