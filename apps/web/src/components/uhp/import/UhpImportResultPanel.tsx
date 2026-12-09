'use client';

import {
  type UhpImportCommitCounts,
  type UhpImportOutcomeTone,
  type UhpImportResultNotes,
  type UhpImportTrackerRefresh,
  uhpImportResultHeading,
  uhpImportTrackerRefreshText,
} from '@/lib/uhp-import-client';
import { Button } from '@hr-portal/ui';
import { AlertTriangle, CheckCircle2, Info, Loader2, Undo2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';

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
  | { status: 'done'; message: string }
  | { status: 'error'; message: string }
  /** No answer came back: the import may have been undone. Worded from the tracker refresh. */
  | { status: 'uncertain' };

/**
 * Counts for this dialog session's batch, plus Undo. The toast primitive has no action
 * slot, so Undo lives here (plan §12.4).
 */
export function UhpImportResultPanel({
  counts,
  revision,
  notes,
  uploading,
  undo,
  undoing,
  canUndo,
  mutationBusy,
  mayHaveSaved,
  screenshots,
  trackerRefresh,
  onUndo,
}: {
  counts: UhpImportCommitCounts;
  /** Changes once per confirmed commit; each new result is scrolled to and announced. */
  revision: number;
  notes: UhpImportResultNotes;
  uploading: boolean;
  undo: UhpImportUndoState;
  undoing: boolean;
  canUndo: boolean;
  /** A commit, its screenshot attach, or an undo is running; Undo waits for it. */
  mutationBusy: boolean;
  /** An attempt this session had an unknown outcome: never claim that nothing was saved. */
  mayHaveSaved: boolean;
  /** The session imports screenshots (not a spreadsheet). */
  screenshots: boolean;
  /** The latest tracker refresh; "refreshed" is said only once it has succeeded. */
  trackerRefresh: UhpImportTrackerRefresh;
  onUndo: () => void;
}) {
  const items: Array<[string, number]> = [
    ['Created', counts.created],
    ['Updated', counts.updated],
    ['Skipped', counts.skipped],
    ['Conflicts', counts.conflicts],
  ];
  if (counts.unchanged) items.splice(2, 0, ['Already up to date', counts.unchanged]);
  if (counts.alreadyImported) items.push(['Saved earlier', counts.alreadyImported]);
  const heading = uhpImportResultHeading(counts, { mayHaveSaved });
  const tone = TONE[heading.tone];
  const sectionRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Rows left after a commit can keep the outcome above the fold on a phone: bring the panel
  // into view and move focus to its heading so screen readers read the outcome. Only on a new
  // result, never on undo or upload updates; the dialog's close focus return is unaffected.
  // Only the dialog body scrolls: scrollIntoView would also shift the dialog's own frame.
  useEffect(() => {
    if (revision === 0) return;
    const section = sectionRef.current;
    const body = section?.closest<HTMLElement>('[data-uhp-import-body]');
    if (section && body) {
      const offset = section.getBoundingClientRect().top - body.getBoundingClientRect().top;
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      body.scrollTo({ top: body.scrollTop + offset, behavior: reduceMotion ? 'auto' : 'smooth' });
    }
    headingRef.current?.focus({ preventScroll: true });
  }, [revision]);

  return (
    <section
      ref={sectionRef}
      data-testid="uhp-import-result"
      data-outcome={heading.tone}
      className={`space-y-3 rounded-lg border p-3 ${tone.panel}`}
      aria-labelledby="uhp-import-result-title"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          ref={headingRef}
          id="uhp-import-result-title"
          tabIndex={-1}
          className="flex items-center gap-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          {tone.icon}
          {heading.title}
        </h3>
        {canUndo && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="uhp-import-undo"
            disabled={mutationBusy}
            onClick={onUndo}
          >
            {undoing ? (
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
        <UhpImportResultNotesList
          notes={notes}
          screenshots={screenshots}
          mayHaveSaved={mayHaveSaved}
          trackerRefresh={trackerRefresh}
        />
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
        {undo.status !== 'idle' && (
          <p
            className={
              undo.status === 'done' ? 'text-foreground' : 'text-rose-700 dark:text-rose-400'
            }
            role={undo.status === 'done' ? undefined : 'alert'}
          >
            {undo.status === 'uncertain'
              ? `No answer came back, so the import may have been undone. ${uhpImportTrackerRefreshText(trackerRefresh)} before trying again.`
              : undo.message}
          </p>
        )}
      </div>
    </section>
  );
}

function contacts(count: number): string {
  return `${count} contact${count === 1 ? '' : 's'}`;
}

function fieldList(fields: ReadonlyArray<string>): string {
  return fields.join(' and ');
}

function NoteBlock({
  testId,
  tone,
  message,
  names,
}: {
  testId: string;
  tone: 'info' | 'warning';
  message: string;
  names?: ReadonlyArray<string>;
}) {
  return (
    <div
      data-testid={testId}
      className={`flex items-start gap-1.5 ${
        tone === 'warning' ? 'text-amber-800 dark:text-amber-300' : 'text-muted-foreground'
      }`}
    >
      {tone === 'warning' ? (
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      ) : (
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      )}
      <div>
        <p>{message}</p>
        {names && names.length > 0 && (
          <ul className="list-disc pl-5">
            {names.map((name, index) => (
              // Names can repeat, so the position is part of the key.
              <li key={`${index}-${name}`}>{name}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** What the counts alone don't say: kept values, missing screenshots, missing outreach. */
function UhpImportResultNotesList({
  notes,
  screenshots,
  mayHaveSaved,
  trackerRefresh,
}: {
  notes: UhpImportResultNotes;
  /** Screenshot imports attach screenshots; spreadsheet imports have none to mention. */
  screenshots: boolean;
  mayHaveSaved: boolean;
  trackerRefresh: UhpImportTrackerRefresh;
}) {
  // Spreadsheet rows never had a screenshot, so the note says only what happened to the client.
  const lead = (count: number) =>
    screenshots ? `Screenshot not attached for ${contacts(count)}: ` : `${contacts(count)}: `;
  return (
    <>
      {mayHaveSaved && (
        <NoteBlock
          testId="uhp-import-may-have-saved"
          tone="warning"
          message={`An earlier attempt got no answer, so some contacts may have been saved by it. ${uhpImportTrackerRefreshText(trackerRefresh)} before importing these contacts again.`}
        />
      )}
      {notes.outreachNotLogged > 0 && (
        <NoteBlock
          testId="uhp-import-outreach-not-logged"
          tone="warning"
          message={`${contacts(notes.outreachNotLogged)} saved without an Initial outreach activity, so they are not counted as reached out. Log the outreach from each client if needed.`}
        />
      )}
      {notes.keptExisting.length > 0 && (
        <NoteBlock
          testId="uhp-import-kept-existing"
          tone="info"
          message="A different value is already on file, so it was kept and not overwritten:"
          names={notes.keptExisting.map(
            (entry) => `${entry.name}: kept the existing ${fieldList(entry.fields)}`
          )}
        />
      )}
      {notes.unchanged.length > 0 && (
        <NoteBlock
          testId="uhp-import-not-attached"
          tone="info"
          message={`${lead(notes.unchanged.length)}Update existing found no blank phone or email to fill, so the existing client was left unchanged.`}
          names={notes.unchanged}
        />
      )}
      {notes.unchangedAfterRetry.length > 0 && (
        <NoteBlock
          testId="uhp-import-not-attached-retry"
          tone="info"
          message={`${lead(notes.unchangedAfterRetry.length)}Update existing found no blank phone or email to fill this time. An earlier attempt was interrupted and may already have filled them; open the client to check.`}
          names={notes.unchangedAfterRetry}
        />
      )}
      {notes.archived.length > 0 && (
        <NoteBlock
          testId="uhp-import-archived"
          tone="warning"
          message={`Screenshot not attached for ${contacts(notes.archived.length)}: an earlier attempt saved them, but the client has since been removed (for example by Undo).`}
          names={notes.archived}
        />
      )}
    </>
  );
}
