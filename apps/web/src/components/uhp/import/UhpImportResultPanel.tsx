'use client';

import {
  type UhpImportCommitCounts,
  type UhpImportOutcomeTone,
  uhpImportResultHeading,
} from '@/lib/uhp-import-client';
import { Button } from '@hr-portal/ui';
import { AlertTriangle, CheckCircle2, Info, Loader2, Undo2 } from 'lucide-react';
import type { ReactNode } from 'react';

// The heading text carries the outcome; colour and icon only reinforce it.
const TONE: Record<UhpImportOutcomeTone, { panel: string; icon: ReactNode }> = {
  saved: {
    panel: 'border-emerald-200 bg-emerald-50/60 dark:border-emerald-900 dark:bg-emerald-950/30',
    icon: (
      <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
    ),
  },
  partial: {
    panel: 'border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/30',
    icon: (
      <AlertTriangle className="h-4 w-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
    ),
  },
  attention: {
    panel: 'border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/30',
    icon: (
      <AlertTriangle className="h-4 w-4 text-amber-700 dark:text-amber-400" aria-hidden="true" />
    ),
  },
  none: {
    panel: 'border-border bg-muted/40',
    icon: <Info className="h-4 w-4 text-muted-foreground" aria-hidden="true" />,
  },
};

export type UhpImportUndoState =
  | { status: 'idle' }
  | { status: 'pending' }
  | { status: 'done'; message: string }
  | { status: 'error'; message: string };

/**
 * Counts for this dialog session's batch, plus Undo. The toast primitive has no action
 * slot, so Undo lives here (plan §12.4).
 */
export function UhpImportResultPanel({
  counts,
  uploading,
  undo,
  canUndo,
  onUndo,
  notAttached,
}: {
  counts: UhpImportCommitCounts;
  uploading: boolean;
  undo: UhpImportUndoState;
  canUndo: boolean;
  onUndo: () => void;
  /** Names of "Update existing" rows that had nothing to fill, so got no screenshot. */
  notAttached: ReadonlyArray<string>;
}) {
  const items: Array<[string, number]> = [
    ['Created', counts.created],
    ['Updated', counts.updated],
    ['Skipped', counts.skipped],
    ['Conflicts', counts.conflicts],
  ];
  if (counts.unchanged) items.splice(2, 0, ['Already up to date', counts.unchanged]);
  if (counts.alreadyImported) items.push(['Saved earlier', counts.alreadyImported]);
  const heading = uhpImportResultHeading(counts);
  const tone = TONE[heading.tone];

  return (
    <section
      data-testid="uhp-import-result"
      data-outcome={heading.tone}
      className={`space-y-3 rounded-lg border p-3 ${tone.panel}`}
      aria-labelledby="uhp-import-result-title"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="uhp-import-result-title" className="flex items-center gap-2 text-sm font-medium">
          {tone.icon}
          {heading.title}
        </h3>
        {canUndo && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="uhp-import-undo"
            disabled={undo.status === 'pending' || uploading}
            onClick={onUndo}
          >
            {undo.status === 'pending' ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Undo2 className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            )}
            Undo import
          </Button>
        )}
      </div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" aria-live="polite">
        {items.map(([label, value]) => (
          <div key={label} className="rounded-md bg-card px-3 py-2">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="text-lg font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-1 text-sm" aria-live="polite">
        {notAttached.length > 0 && (
          <div
            data-testid="uhp-import-not-attached"
            className="flex items-start gap-1.5 text-muted-foreground"
          >
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <div>
              <p>
                Screenshot not attached for {notAttached.length} contact
                {notAttached.length === 1 ? '' : 's'}: Update existing found no blank phone or email
                to fill, so the existing client was left unchanged.
              </p>
              <ul className="list-disc pl-5">
                {notAttached.map((name, index) => (
                  // Names can repeat, so the position is part of the key.
                  <li key={`${index}-${name}`}>{name}</li>
                ))}
              </ul>
            </div>
          </div>
        )}
        {uploading && (
          <p className="flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            Attaching screenshots…
          </p>
        )}
        {canUndo && undo.status === 'idle' && (
          <p className="text-xs text-muted-foreground">
            Undo is available for 24 hours. It removes the clients this import created, unless
            someone has already worked on them. It does not reverse filled-in phone or email
            details.
          </p>
        )}
        {(undo.status === 'done' || undo.status === 'error') && (
          <p
            className={
              undo.status === 'error' ? 'text-rose-700 dark:text-rose-400' : 'text-foreground'
            }
            role={undo.status === 'error' ? 'alert' : undefined}
          >
            {undo.message}
          </p>
        )}
      </div>
    </section>
  );
}
