'use client';

import { Checkbox, Label } from '@hr-portal/ui';
import type { ReactNode } from 'react';

interface TicketTelegramShareFieldProps {
  id: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  hasSummary: boolean;
  disabled?: boolean;
}

/** Opt-in consent for posting an IT ticket's resolution summary to the Telegram community forum. */
export function TicketTelegramShareField({
  id,
  checked,
  onCheckedChange,
  hasSummary,
  disabled = false,
}: TicketTelegramShareFieldProps): ReactNode {
  return (
    <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3">
      <div className="flex items-start gap-2.5">
        <Checkbox
          id={id}
          checked={checked}
          disabled={disabled || !hasSummary}
          onCheckedChange={(value) => onCheckedChange(value === true)}
          className="mt-0.5"
        />
        <div className="space-y-1">
          <Label htmlFor={id} className="cursor-pointer font-medium">
            Share resolution summary in the Telegram forum
          </Label>
          <p className="text-xs text-muted-foreground">
            Adds this summary to the Ticket Progress Feed post. If the ticket came from a forum
            post, the bot also replies to that post. Everyone in the forum can read it.
          </p>
          {!hasSummary ? (
            <p className="text-xs text-muted-foreground">
              Write a resolution summary to enable sharing.
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
