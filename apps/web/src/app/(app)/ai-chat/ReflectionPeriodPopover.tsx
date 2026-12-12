'use client';

import { FilterDateInput } from '@/components/data-display/FilterControls';
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hr-portal/ui';
import { CalendarRange } from 'lucide-react';

const EARLIER_MONTHS = [0, 1, 2, 3, 4, 5, 6] as const;

export function periodSummary(periodKey: string, monthsBack: number): string {
  return monthsBack === 0 ? periodKey : `${periodKey} +${monthsBack}`;
}

/**
 * Admin-only control for the 5% Reflection month and look-back. Questions are routed to the
 * source automatically (D20), so this is not a source picker: it only sets the period used when
 * a question is about reflections.
 */
export function ReflectionPeriodPopover({
  periodKey,
  monthsBack,
  onPeriodKeyChange,
  onMonthsBackChange,
  disabled,
  existingThread = false,
  storedPeriod,
}: {
  periodKey: string;
  monthsBack: number;
  onPeriodKeyChange: (value: string) => void;
  onMonthsBackChange: (value: number) => void;
  disabled: boolean;
  /**
   * The conversation is already open. The server keeps the period a thread started with and
   * ignores a new one, so the control shows the stored value read-only instead of a choice that
   * would have no effect.
   */
  existingThread?: boolean;
  /**
   * The period on record for the open conversation: a summary (`2026-12 +2`), `null` when the
   * thread has none yet (its first reflection question sets it), `undefined` when unknown.
   */
  storedPeriod?: string | null | undefined;
}) {
  const summary = periodSummary(periodKey, monthsBack);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="shrink-0 px-3"
          aria-label={
            existingThread
              ? storedPeriod
                ? `Reflection period: ${storedPeriod} for this conversation`
                : 'Reflection period: fixed for this conversation'
              : `Reflection period: ${summary}`
          }
          disabled={disabled}
        >
          <CalendarRange aria-hidden="true" />
          <span className="hidden sm:inline">Reflection period</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-3">
        <div>
          <p className="text-sm font-semibold">Reflection period</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Used when your question is about 5% Reflections.
          </p>
        </div>
        {existingThread ? (
          <div className="space-y-1 text-sm" data-testid="period-fixed">
            {storedPeriod ? (
              <p>
                Period for this conversation: <span className="font-semibold">{storedPeriod}</span>
              </p>
            ) : storedPeriod === null ? (
              <p data-testid="period-unset">
                No period yet. It is set by the first question about 5% Reflections in this
                conversation.
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              This conversation keeps the period it started with. Start a new conversation to choose
              another one.
            </p>
          </div>
        ) : (
          <>
            <FilterDateInput
              type="month"
              label="Month"
              ariaLabel="Reflection month"
              value={periodKey}
              onChange={onPeriodKeyChange}
              isScope
            />
            <Select
              value={String(monthsBack)}
              onValueChange={(value) => onMonthsBackChange(Number(value))}
            >
              <SelectTrigger aria-label="Earlier months to include">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EARLIER_MONTHS.map((count) => (
                  <SelectItem key={count} value={String(count)}>
                    {count === 0
                      ? 'Selected month only'
                      : `+${count} earlier month${count === 1 ? '' : 's'}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
