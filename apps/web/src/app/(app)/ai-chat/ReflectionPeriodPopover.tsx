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
}: {
  periodKey: string;
  monthsBack: number;
  onPeriodKeyChange: (value: string) => void;
  onMonthsBackChange: (value: number) => void;
  disabled: boolean;
}) {
  const summary = periodSummary(periodKey, monthsBack);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="shrink-0 px-3"
          aria-label={`Reflection period: ${summary}`}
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
        <FilterDateInput
          type="month"
          label="Reflection month"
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
      </PopoverContent>
    </Popover>
  );
}
