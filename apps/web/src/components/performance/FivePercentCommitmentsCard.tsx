'use client';

import {
  useMyFivePercentCommitments,
  useUpdateFivePercentCommitment,
} from '@/hooks/useFivePercentCommitments';
import { getErrorMessage } from '@/lib/api-error';
import {
  type CommitmentWithStatus,
  MISSED_REASON_MAX_LENGTH,
  daysUntilDue,
  formatCommitmentMonth,
  formatDueDate,
  splitCommitments,
} from '@/lib/performance/five-percent-commitments';
import {
  type UpdateFivePercentCommitmentInput,
  fivePercentMissedReasonSchema,
} from '@/lib/schemas/performance.schema';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Progress,
  Skeleton,
  Textarea,
  cn,
  useToast,
} from '@hr-portal/ui';
import { AlertTriangle, ChevronDown, Pencil, RotateCcw } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

type FivePercentCommitmentsCardProps = {
  /** Scroll the card into view once loaded (used by reminder links). */
  focus?: boolean;
};

type ReasonDialogState = { item: CommitmentWithStatus; mode: 'archive' | 'edit' } | null;

function formatTimestamp(value: string): string {
  return new Date(value).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'Asia/Manila',
  });
}

function DueText({ item, now }: { item: CommitmentWithStatus; now: Date }) {
  if (item.status === 'done' || item.status === 'done_late') {
    return (
      <span className="text-xs text-emerald-700 dark:text-emerald-400">
        {item.status === 'done_late' ? 'Done late' : 'Done'}{' '}
        {formatTimestamp(item.completedAt ?? '')}
      </span>
    );
  }
  if (item.status === 'overdue') {
    return (
      <>
        <Badge variant="error">Overdue</Badge>
        <span className="text-xs text-rose-700 dark:text-rose-400">
          Was due {formatDueDate(item.dueDate)}
        </span>
      </>
    );
  }
  const days = daysUntilDue(item.monthKey, now);
  const left = days <= 0 ? 'due today' : days === 1 ? '1 day left' : `${days} days left`;
  return (
    <span
      className={cn(
        'text-xs',
        days <= 7 ? 'font-medium text-amber-700 dark:text-amber-400' : 'text-muted-foreground'
      )}
    >
      Due {formatDueDate(item.dueDate)} · {left}
    </span>
  );
}

function ArchiveStatusBadge({ status }: { status: CommitmentWithStatus['status'] }) {
  if (status === 'done') return <Badge variant="success">Done</Badge>;
  if (status === 'done_late') return <Badge variant="warning">Done late</Badge>;
  return <Badge variant="secondary">Not done</Badge>;
}

export function FivePercentCommitmentsCard({
  focus = false,
}: FivePercentCommitmentsCardProps): ReactNode {
  const { addToast } = useToast();
  const commitmentsQuery = useMyFivePercentCommitments();
  const updateCommitment = useUpdateFivePercentCommitment();
  const containerRef = useRef<HTMLDivElement>(null);
  const hasFocusedRef = useRef(false);
  const [now] = useState(() => new Date());
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [dialog, setDialog] = useState<ReasonDialogState>(null);
  const [reasonDraft, setReasonDraft] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const data = commitmentsQuery.data;

  const split = useMemo(() => (data ? splitCommitments(data, now) : null), [data, now]);

  useEffect(() => {
    if (!focus || hasFocusedRef.current || commitmentsQuery.isLoading) return;
    hasFocusedRef.current = true;
    containerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focus, commitmentsQuery.isLoading]);

  const update = (variables: UpdateFivePercentCommitmentInput, failureTitle: string) =>
    updateCommitment.mutate(variables, {
      onError: (error) =>
        addToast({
          title: failureTitle,
          description: getErrorMessage(error, 'Please try again.'),
          variant: 'error',
        }),
    });

  const openReasonDialog = (item: CommitmentWithStatus, mode: 'archive' | 'edit') => {
    setReasonDraft(mode === 'edit' ? (item.reason ?? '') : '');
    setReasonError(null);
    setDialog({ item, mode });
  };

  const submitReason = () => {
    if (!dialog) return;
    const parsed = fivePercentMissedReasonSchema.safeParse(reasonDraft);
    if (!parsed.success) {
      setReasonError(parsed.error.issues[0]?.message ?? 'Add a short reason.');
      return;
    }
    const { item, mode } = dialog;
    update(
      {
        reflectionId: item.reflectionId,
        area: item.area,
        action: mode === 'archive' ? 'archive' : 'update_reason',
        reason: parsed.data,
      },
      'Could not save the reason'
    );
    setDialog(null);
  };

  if (commitmentsQuery.isLoading) {
    return <Skeleton className="h-48 w-full" />;
  }

  if (commitmentsQuery.isError) {
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4 text-sm">
          <span className="text-muted-foreground">We couldn&apos;t load your commitments.</span>
          <Button variant="outline" size="sm" onClick={() => void commitmentsQuery.refetch()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!(data?.latestMonthKey && split)) {
    return (
      <Card data-testid="five-percent-commitments">
        <CardHeader>
          <CardTitle>Your commitments</CardTitle>
          <CardDescription>
            After you submit a 5% Reflection, your Work, Family, and Personal actions appear here so
            you can tick them off as you complete them.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const latestMonthKey = data.latestMonthKey;
  const latest = split.current.filter((item) => item.monthKey === latestMonthKey);
  const overdue = split.current.filter((item) => item.status === 'overdue');
  const done = latest.filter(
    (item) => item.status === 'done' || item.status === 'done_late'
  ).length;
  const total = latest.length;
  const archiveByMonth = new Map<string, Array<CommitmentWithStatus>>();
  for (const item of split.archive) {
    archiveByMonth.set(item.monthKey, [...(archiveByMonth.get(item.monthKey) ?? []), item]);
  }

  return (
    <div ref={containerRef} className="scroll-mt-24 space-y-4">
      {overdue.length > 0 ? (
        <div
          aria-live="polite"
          className="flex items-start gap-3 rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>
            <span className="font-medium">
              {overdue.length === 1
                ? '1 commitment is past due.'
                : `${overdue.length} commitments are past due.`}
            </span>{' '}
            Tick {overdue.length === 1 ? 'it' : 'them'} off if you finished, or choose
            &quot;Didn&apos;t finish&quot; and add a short reason.
          </p>
        </div>
      ) : null}

      <Card data-testid="five-percent-commitments">
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1.5">
              <CardTitle>Your commitments</CardTitle>
              <CardDescription>
                From your {formatCommitmentMonth(latestMonthKey)} 5% Reflection, due{' '}
                {formatDueDate(latest[0]?.dueDate ?? '')}. Tick each one off when it&apos;s done.
                While any are open, you&apos;ll get a reminder every Monday and Thursday.
              </CardDescription>
            </div>
            <Badge variant={done === total ? 'success' : 'secondary'}>
              {done} of {total} done
            </Badge>
          </div>
          <Progress
            value={total ? (done / total) * 100 : 0}
            className="mt-3 h-2"
            aria-label={`${done} of ${total} commitments done`}
          />
        </CardHeader>
        <CardContent className="space-y-3">
          {split.current.map((item) => {
            const id = `five-percent-commitment-${item.monthKey}-${item.area}`;
            const isDone = item.status === 'done' || item.status === 'done_late';
            return (
              <div
                key={id}
                data-testid={`commitment-${item.monthKey}-${item.area}`}
                className={cn(
                  'flex items-start gap-3 rounded-lg border p-3 transition-colors',
                  isDone
                    ? 'border-emerald-200 bg-emerald-50/60 dark:border-emerald-900 dark:bg-emerald-950/30'
                    : item.status === 'overdue'
                      ? 'border-rose-200 dark:border-rose-900'
                      : 'border-border'
                )}
              >
                <Checkbox
                  id={id}
                  checked={isDone}
                  className="mt-0.5"
                  onCheckedChange={(checked) =>
                    update(
                      {
                        reflectionId: item.reflectionId,
                        area: item.area,
                        completed: checked === true,
                      },
                      'Could not update commitment'
                    )
                  }
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Label htmlFor={id} className="cursor-pointer font-medium">
                      {item.label}
                      {item.monthKey === latestMonthKey ? null : (
                        <span className="ml-2 text-xs font-normal text-muted-foreground">
                          from {formatCommitmentMonth(item.monthKey)}
                        </span>
                      )}
                    </Label>
                    <DueText item={item} now={now} />
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                    {item.action}
                  </p>
                </div>
                {item.status === 'overdue' ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => openReasonDialog(item, 'archive')}
                  >
                    Didn&apos;t finish
                  </Button>
                ) : null}
              </div>
            );
          })}
          {total > 0 && done === total && overdue.length === 0 ? (
            <p className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
              All done. Nice work following through!
            </p>
          ) : null}
        </CardContent>
      </Card>

      {split.archive.length > 0 ? (
        <Card data-testid="five-percent-commitment-archive">
          <CardHeader className="py-4">
            <Button
              variant="ghost"
              className="-mx-2 h-auto justify-between px-2 py-1 text-left"
              aria-expanded={archiveOpen}
              onClick={() => setArchiveOpen((open) => !open)}
            >
              <span className="font-semibold">Past commitments ({split.archive.length})</span>
              <ChevronDown
                className={cn('h-4 w-4 transition-transform', archiveOpen && 'rotate-180')}
                aria-hidden
              />
            </Button>
          </CardHeader>
          {archiveOpen ? (
            <CardContent className="space-y-5">
              {[...archiveByMonth.entries()].map(([monthKey, items]) => (
                <section key={monthKey} className="space-y-2">
                  <h3 className="text-sm font-medium text-foreground">
                    {formatCommitmentMonth(monthKey)} reflection
                    <span className="ml-2 font-normal text-muted-foreground">
                      due {formatDueDate(items[0]?.dueDate ?? '')}
                    </span>
                  </h3>
                  {items.map((item) => (
                    <div
                      key={`${item.monthKey}-${item.area}`}
                      data-testid={`archived-${item.monthKey}-${item.area}`}
                      className="space-y-1.5 rounded-lg border border-border p-3"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{item.label}</span>
                        <ArchiveStatusBadge status={item.status} />
                      </div>
                      <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                        {item.action}
                      </p>
                      {item.status === 'not_done' ? (
                        <>
                          <p className="whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 text-sm">
                            <span className="font-medium">Reason: </span>
                            {item.reason}
                          </p>
                          <div className="flex flex-wrap gap-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openReasonDialog(item, 'edit')}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              Edit reason
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() =>
                                update(
                                  {
                                    reflectionId: item.reflectionId,
                                    area: item.area,
                                    action: 'restore',
                                  },
                                  'Could not restore commitment'
                                )
                              }
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              Restore
                            </Button>
                          </div>
                        </>
                      ) : null}
                    </div>
                  ))}
                </section>
              ))}
            </CardContent>
          ) : null}
        </Card>
      ) : null}

      <Dialog open={dialog !== null} onOpenChange={(open) => (open ? null : setDialog(null))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {dialog?.mode === 'edit' ? 'Edit reason' : "Why didn't this happen?"}
            </DialogTitle>
            <DialogDescription>
              {dialog
                ? `${dialog.item.label}: ${dialog.item.action}`
                : 'Add a short reason for this commitment.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="commitment-missed-reason">Reason</Label>
            <Textarea
              id="commitment-missed-reason"
              rows={4}
              maxLength={MISSED_REASON_MAX_LENGTH}
              value={reasonDraft}
              onChange={(event) => {
                setReasonDraft(event.target.value);
                setReasonError(null);
              }}
              placeholder="What got in the way? What would you do differently next time?"
            />
            <div className="flex justify-between gap-3 text-xs">
              <span className="text-destructive">{reasonError}</span>
              <span className="text-muted-foreground">
                {reasonDraft.length}/{MISSED_REASON_MAX_LENGTH}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Only you and the leadership team reviewing 5% Reflections can see this.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button onClick={submitReason}>
              {dialog?.mode === 'edit' ? 'Save reason' : 'Archive with reason'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
