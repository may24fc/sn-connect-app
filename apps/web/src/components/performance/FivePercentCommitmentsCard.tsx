'use client';

import {
  useMyFivePercentCommitments,
  useToggleFivePercentCommitment,
} from '@/hooks/useFivePercentCommitments';
import { getErrorMessage } from '@/lib/api-error';
import { formatCommitmentMonth } from '@/lib/performance/five-percent-commitments';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Label,
  Progress,
  Skeleton,
  cn,
  useToast,
} from '@hr-portal/ui';
import { type ReactNode, useEffect, useRef } from 'react';

type FivePercentCommitmentsCardProps = {
  /** Scroll the card into view once loaded (used by reminder links). */
  focus?: boolean;
};

function formatDoneDate(value: string): string {
  return new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function FivePercentCommitmentsCard({
  focus = false,
}: FivePercentCommitmentsCardProps): ReactNode {
  const { addToast } = useToast();
  const commitmentsQuery = useMyFivePercentCommitments();
  const toggleCommitment = useToggleFivePercentCommitment();
  const cardRef = useRef<HTMLDivElement>(null);
  const hasFocusedRef = useRef(false);
  const data = commitmentsQuery.data;

  useEffect(() => {
    if (!focus || hasFocusedRef.current || commitmentsQuery.isLoading) return;
    hasFocusedRef.current = true;
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focus, commitmentsQuery.isLoading]);

  if (commitmentsQuery.isLoading) {
    return <Skeleton className="h-48 w-full" />;
  }

  if (commitmentsQuery.isError) {
    return (
      <Card ref={cardRef}>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4 text-sm">
          <span className="text-muted-foreground">We couldn&apos;t load your commitments.</span>
          <Button variant="outline" size="sm" onClick={() => void commitmentsQuery.refetch()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!data) {
    return (
      <Card ref={cardRef} data-testid="five-percent-commitments">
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

  const total = data.commitments.length;
  const done = data.commitments.filter((commitment) => commitment.completedAt).length;
  const allDone = done === total;

  return (
    <Card ref={cardRef} data-testid="five-percent-commitments" className="scroll-mt-24">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>Your commitments</CardTitle>
            <CardDescription>
              From your {formatCommitmentMonth(data.monthKey)} 5% Reflection. Tick each one off when
              it&apos;s done. While any are open, you&apos;ll get a reminder every Monday and
              Thursday.
            </CardDescription>
          </div>
          <Badge variant={allDone ? 'success' : 'secondary'}>
            {done} of {total} done
          </Badge>
        </div>
        <Progress
          value={(done / total) * 100}
          className="mt-3 h-2"
          aria-label={`${done} of ${total} commitments done`}
        />
      </CardHeader>
      <CardContent className="space-y-3">
        {data.commitments.map((commitment) => {
          const id = `five-percent-commitment-${commitment.area}`;
          const isDone = Boolean(commitment.completedAt);

          return (
            <div
              key={commitment.area}
              className={cn(
                'flex items-start gap-3 rounded-lg border p-3 transition-colors',
                isDone
                  ? 'border-emerald-200 bg-emerald-50/60 dark:border-emerald-900 dark:bg-emerald-950/30'
                  : 'border-border'
              )}
            >
              <Checkbox
                id={id}
                checked={isDone}
                className="mt-0.5"
                onCheckedChange={(checked) =>
                  toggleCommitment.mutate(
                    {
                      reflectionId: data.reflectionId,
                      area: commitment.area,
                      completed: checked === true,
                    },
                    {
                      onError: (error) =>
                        addToast({
                          title: 'Could not update commitment',
                          description: getErrorMessage(error, 'Please try again.'),
                          variant: 'error',
                        }),
                    }
                  )
                }
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Label htmlFor={id} className="cursor-pointer font-medium">
                    {commitment.label}
                  </Label>
                  {commitment.completedAt ? (
                    <span className="text-xs text-emerald-700 dark:text-emerald-400">
                      Done {formatDoneDate(commitment.completedAt)}
                    </span>
                  ) : null}
                </div>
                <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                  {commitment.action}
                </p>
              </div>
            </div>
          );
        })}
        {allDone ? (
          <p className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
            All three done. Nice work following through!
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
