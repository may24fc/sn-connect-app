'use client';

import {
  UHP_IMPORT_CHOICE_LABELS,
  type UhpImportField,
  type UhpImportFieldEdit,
  type UhpImportFocusField,
  type UhpImportRowChoice,
  canApproveUhpImportEmail,
  uhpImportChoiceOptions,
  uhpImportConflictMessage,
  uhpImportEffectiveEmail,
  uhpImportEmailState,
  uhpImportRowProblem,
  uhpImportRowProblemField,
  uhpImportRowWarning,
} from '@/lib/uhp-import-client';
import {
  Badge,
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  tableHeadTextClassName,
  tableHeaderClassName,
} from '@hr-portal/ui';
import { AlertTriangle, Check, ExternalLink, Info, Loader2 } from 'lucide-react';
import type { ReactNode } from 'react';
import type { UhpImportRow } from './types';
import type { UhpImportDetailOrigin } from './useClientDetailFocus';

// Desktop columns: Action, Name, Phone, Email, Match, and Screenshot when rows have one
// (plan §12.3, §13.3). Spreadsheet rows have none, so that column is dropped.
const GRID_WITH_SCREENSHOT =
  'md:grid md:grid-cols-[10rem_minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.4fr)_6.5rem] md:items-start md:gap-3';
const GRID_WITHOUT_SCREENSHOT =
  'md:grid md:grid-cols-[10rem_minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.4fr)] md:items-start md:gap-3';

const HEADERS = ['Action', 'Name', 'Phone', 'Email', 'Match'] as const;

const FIELD_LABELS: Record<UhpImportField, string> = {
  name: 'Name',
  phone: 'Phone',
  email: 'Email',
};

/** The id of a row's control, shared with the footer's Show button. */
export function uhpImportFieldId(clientKey: string, field: UhpImportFocusField): string {
  return `uhp-import-${clientKey}-${field}`;
}

/**
 * Scrolls the control that fixes a row's problem into view and focuses it. The client picker
 * only exists for an Update row, so a missing control falls back to the action picker.
 */
export function focusUhpImportField(clientKey: string, field: UhpImportFocusField): void {
  const element =
    document.getElementById(uhpImportFieldId(clientKey, field)) ??
    document.getElementById(uhpImportFieldId(clientKey, 'action'));
  if (!element) return;
  element.scrollIntoView({ block: 'center' });
  element.focus();
}

type RowHandlers = {
  onEdit: (clientKey: string, edit: UhpImportFieldEdit) => void;
  onEmailApproval: (clientKey: string, approved: boolean) => void;
  onChoice: (clientKey: string, choice: UhpImportRowChoice) => void;
  onTarget: (clientKey: string, targetClientId: string) => void;
  onOpenClient: (clientId: string, origin: UhpImportDetailOrigin) => void;
};

export function UhpImportReviewGrid({
  rows,
  checking,
  disabled,
  ...handlers
}: RowHandlers & {
  rows: ReadonlyArray<UhpImportRow>;
  checking: boolean;
  disabled: boolean;
}) {
  const rowNumber = new Map(rows.map((row, index) => [row.clientKey, index + 1]));
  const withScreenshots = rows.some((row) => row.previewUrl !== null);
  const grid = withScreenshots ? GRID_WITH_SCREENSHOT : GRID_WITHOUT_SCREENSHOT;
  const headers = withScreenshots ? [...HEADERS, 'Screenshot'] : HEADERS;
  // Table semantics, so screen readers announce rows and columns (plan §13.4, follow-up 3).
  // The header row is hidden below md, where each card labels its own fields.
  return (
    // biome-ignore lint/a11y/useSemanticElements: ARIA table roles: a native table cannot reflow into the 390px cards
    <div className="rounded-lg md:border" role="table" aria-label="Contacts to review">
      {/* biome-ignore lint/a11y/useSemanticElements: ARIA table roles: a native table cannot reflow into the 390px cards */}
      <div role="rowgroup" className="hidden md:block">
        {/* biome-ignore lint/a11y/useSemanticElements lint/a11y/useFocusableInteractive: ARIA table roles: a native table cannot reflow into the 390px cards; rows are not interactive */}
        <div
          role="row"
          className={`rounded-t-lg px-3 py-2 ${grid} ${tableHeaderClassName} ${tableHeadTextClassName}`}
        >
          {headers.map((header) => (
            // biome-ignore lint/a11y/useSemanticElements: ARIA table roles: a native table cannot reflow into the 390px cards
            <span key={header} role="columnheader">
              {header}
            </span>
          ))}
        </div>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: ARIA table roles: a native table cannot reflow into the 390px cards */}
      <div className="space-y-3 md:space-y-0" role="rowgroup">
        {rows.map((row) => (
          <ReviewRow
            key={row.clientKey}
            grid={grid}
            withScreenshot={withScreenshots}
            row={row}
            number={rowNumber.get(row.clientKey) ?? 0}
            duplicateOfNumber={
              row.match?.batchDuplicateOf ? rowNumber.get(row.match.batchDuplicateOf) : undefined
            }
            checking={checking}
            disabled={disabled}
            {...handlers}
          />
        ))}
      </div>
    </div>
  );
}

function ReviewRow({
  grid,
  withScreenshot,
  row,
  number,
  duplicateOfNumber,
  checking,
  disabled,
  onEdit,
  onEmailApproval,
  onChoice,
  onTarget,
  onOpenClient,
}: RowHandlers & {
  grid: string;
  withScreenshot: boolean;
  row: UhpImportRow;
  number: number;
  duplicateOfNumber: number | undefined;
  checking: boolean;
  disabled: boolean;
}) {
  const idPrefix = `uhp-import-${row.clientKey}`;
  const options = uhpImportChoiceOptions(row.match);
  const problem = uhpImportRowProblem(row);
  // A pending decision is shown beside the action control instead.
  const rowNote = problem === row.decisionNeeded ? null : problem;
  const warning = uhpImportRowWarning(row);
  const emailState = uhpImportEmailState(row);
  // `aria-describedby` points only at notes that are rendered: the note and the warning exist
  // only when they have text, and the decision text only while a decision is pending.
  const noteId = rowNote ? `${idPrefix}-problem` : undefined;
  const warningId = warning ? `${idPrefix}-email-warning` : undefined;
  const decisionId = row.decisionNeeded ? `${idPrefix}-decision` : undefined;
  const problemField = uhpImportRowProblemField(row);
  const noteFor = (field: UhpImportFocusField) => (problemField === field ? noteId : undefined);
  const matches = row.match?.matches ?? [];

  return (
    // biome-ignore lint/a11y/useSemanticElements lint/a11y/useFocusableInteractive: ARIA table roles: a native table cannot reflow into the 390px cards; rows are not interactive
    <div
      role="row"
      data-testid="uhp-import-row"
      data-choice={row.choice}
      data-decision-needed={row.decisionNeeded ? 'true' : undefined}
      data-check-state={row.checkState}
      data-email-state={emailState === 'ok' ? undefined : emailState}
      className="space-y-3 rounded-lg border p-3 md:space-y-0 md:rounded-none md:border-0 md:border-b md:last:border-b-0"
      aria-label={`Contact ${number}`}
    >
      <div className={`space-y-3 md:space-y-0 ${grid}`}>
        {/* biome-ignore lint/a11y/useSemanticElements: ARIA table roles: a native table cannot reflow into the 390px cards */}
        <div className="space-y-1" role="cell">
          <Label htmlFor={`${idPrefix}-action`} className="md:sr-only">
            Action<span className="sr-only"> for contact {number}</span>
          </Label>
          {/* An empty value shows the placeholder until the user decides again. */}
          <Select
            value={row.decisionNeeded ? '' : row.choice}
            disabled={disabled || (options.length < 2 && !row.decisionNeeded)}
            onValueChange={(next) => {
              const choice = options.find((option) => option === next);
              if (choice) onChoice(row.clientKey, choice);
            }}
          >
            <SelectTrigger
              id={`${idPrefix}-action`}
              data-testid="uhp-import-row-action"
              aria-describedby={decisionId ?? noteFor('action')}
            >
              <SelectValue placeholder="Choose an action" />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={option} value={option}>
                  {UHP_IMPORT_CHOICE_LABELS[option]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {row.decisionNeeded && (
            <div className="text-sm" data-testid="uhp-import-row-decision">
              <RowNote id={`${idPrefix}-decision`}>{row.decisionNeeded}</RowNote>
            </div>
          )}
          {/* Always shown for Update, so the client being written is visible and never implied. */}
          {row.choice === 'update' && !row.decisionNeeded && matches.length > 0 && (
            <>
              <Label htmlFor={`${idPrefix}-target`} className="text-xs text-muted-foreground">
                Client to update
              </Label>
              <Select
                value={row.targetClientId ?? ''}
                disabled={disabled}
                onValueChange={(next) => onTarget(row.clientKey, next)}
              >
                <SelectTrigger id={`${idPrefix}-target`} aria-describedby={noteFor('target')}>
                  <SelectValue placeholder="Choose a client" />
                </SelectTrigger>
                <SelectContent>
                  {matches.map((match) => (
                    <SelectItem key={match.id} value={match.id}>
                      {match.name}
                      {match.phone || match.email ? ` · ${match.phone ?? match.email}` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}
        </div>
        {(['name', 'phone', 'email'] as const).map((field) => (
          <FieldCell
            key={field}
            id={`${idPrefix}-${field}`}
            label={FIELD_LABELS[field]}
            number={number}
            value={row[field]}
            field={field}
            lowConfidence={row.lowConfidence.includes(field)}
            required={field === 'name' && row.choice !== 'skip'}
            disabled={disabled}
            describedBy={joinIds(noteFor(field), field === 'email' ? warningId : undefined)}
            keepEmail={
              field === 'email' && canApproveUhpImportEmail(row)
                ? uhpImportEffectiveEmail(row) !== null
                : null
            }
            onEmailApproval={(approved) => onEmailApproval(row.clientKey, approved)}
            onChange={(value) => onEdit(row.clientKey, { [field]: value })}
          />
        ))}
        <MatchCell
          row={row}
          checking={checking}
          duplicateOfNumber={duplicateOfNumber}
          rowNote={rowNote}
          noteId={noteId}
          warning={warning}
          warningId={warningId}
          onOpenClient={onOpenClient}
        />
        {withScreenshot && (
          // biome-ignore lint/a11y/useSemanticElements: ARIA table roles: a native table cannot reflow into the 390px cards
          <div className="order-first md:order-none" role="cell">
            {/* Object URL of the screenshot in browser memory; revoked when the dialog closes. */}
            {row.previewUrl && (
              <img
                src={row.previewUrl}
                alt={`Screenshot for contact ${number}`}
                className="h-16 w-16 rounded-md border object-cover"
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** The Match column: the duplicate-check summary, matches, and the row's notes. */
function MatchCell({
  row,
  checking,
  duplicateOfNumber,
  rowNote,
  noteId,
  warning,
  warningId,
  onOpenClient,
}: Pick<RowHandlers, 'onOpenClient'> & {
  row: UhpImportRow;
  checking: boolean;
  duplicateOfNumber: number | undefined;
  rowNote: string | null;
  noteId: string | undefined;
  warning: string | null;
  warningId: string | undefined;
}) {
  const matches = row.match?.matches ?? [];
  return (
    // biome-ignore lint/a11y/useSemanticElements: ARIA table roles: a native table cannot reflow into the 390px cards
    <div className="space-y-1 text-sm" role="cell">
      <span className="text-xs font-medium text-muted-foreground md:hidden">Match</span>
      <MatchSummary row={row} checking={checking} duplicateOfNumber={duplicateOfNumber} />
      {matches.length > 0 && !row.match?.batchDuplicateOf && (
        <ul className="space-y-1">
          {matches.map((match) => (
            <li key={match.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 break-words">
                {match.name}
                {match.phone || match.email ? (
                  <span className="text-muted-foreground"> · {match.phone ?? match.email}</span>
                ) : null}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                onClick={(event) =>
                  onOpenClient(match.id, {
                    opener: event.currentTarget,
                    clientKey: row.clientKey,
                  })
                }
                aria-label={`Open existing client ${match.name}`}
              >
                <ExternalLink className="mr-1 h-3 w-3" aria-hidden="true" />
                Open existing
              </Button>
            </li>
          ))}
        </ul>
      )}
      {/* Inside a cell, so the table semantics hold; this is the row's status column. */}
      {(row.conflict || rowNote || warning) && (
        <div className="space-y-1 pt-1">
          {row.conflict && (
            <RowNote>Not saved: {uhpImportConflictMessage(row.conflict.reason)}</RowNote>
          )}
          {rowNote && <RowNote id={noteId}>{rowNote}</RowNote>}
          {/* Soft validation: never blocks Confirm. */}
          {warning && (
            <RowNote tone="warning" id={warningId}>
              {warning}
            </RowNote>
          )}
        </div>
      )}
    </div>
  );
}

function FieldCell({
  id,
  label,
  number,
  value,
  field,
  lowConfidence,
  required,
  disabled,
  describedBy: described,
  keepEmail,
  onEmailApproval,
  onChange,
}: {
  id: string;
  label: string;
  number: number;
  value: string;
  field: UhpImportField;
  lowConfidence: boolean;
  required: boolean;
  disabled: boolean;
  /** Ids of the row's rendered note or warning about this field. */
  describedBy: string | undefined;
  /** Set only for an email the user may keep: whether it is kept. Null shows no toggle. */
  keepEmail: boolean | null;
  onEmailApproval: (approved: boolean) => void;
  onChange: (value: string) => void;
}) {
  const hintId = `${id}-hint`;
  const keep = keepEmail === true;
  const describedBy = joinIds(lowConfidence ? hintId : undefined, described);
  return (
    // biome-ignore lint/a11y/useSemanticElements: ARIA table roles: a native table cannot reflow into the 390px cards
    <div className="space-y-1" role="cell">
      <Label htmlFor={id} className="md:sr-only">
        {label}
        <span className="sr-only"> for contact {number}</span>
      </Label>
      <Input
        id={id}
        value={value}
        type={field === 'email' ? 'email' : 'text'}
        inputMode={field === 'phone' ? 'tel' : undefined}
        maxLength={field === 'name' ? 300 : field === 'email' ? 320 : 30}
        required={required}
        aria-required={required}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
      {keepEmail !== null && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="uhp-import-email-keep"
          aria-pressed={keep}
          disabled={disabled}
          className={keep ? 'border-primary/40 bg-primary-muted text-primary' : undefined}
          onClick={() => onEmailApproval(!keep)}
        >
          {keep && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
          Keep this email
        </Button>
      )}
      {lowConfidence && (
        <p
          id={hintId}
          className="flex items-center gap-1 text-xs text-amber-800 dark:text-amber-300"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Low confidence: check this
        </p>
      )}
    </div>
  );
}

function MatchSummary({
  row,
  checking,
  duplicateOfNumber,
}: {
  row: UhpImportRow;
  checking: boolean;
  duplicateOfNumber: number | undefined;
}) {
  const stale = row.checkState === 'stale';
  let summary: ReactNode;
  if (row.checkState === 'pending' || (stale && !row.match)) {
    summary = checking ? (
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        Checking…
      </span>
    ) : (
      <span className="text-muted-foreground">Not checked yet</span>
    );
  } else if (row.match?.batchDuplicateOf) {
    summary = (
      <Badge variant="warning">
        Duplicate of {duplicateOfNumber ? `contact ${duplicateOfNumber}` : 'another row'}
      </Badge>
    );
  } else if (row.match?.strength === 'strong') {
    summary = <Badge variant="warning">Phone or email already on file</Badge>;
  } else if (row.match?.strength === 'name') {
    summary = <Badge variant="warning">Same name already on file</Badge>;
  } else {
    summary = <Badge variant="success">New contact</Badge>;
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {summary}
      {stale && (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Info className="h-3.5 w-3.5" aria-hidden="true" />
          Needs re-check
        </span>
      )}
    </div>
  );
}

function joinIds(...ids: Array<string | undefined>): string | undefined {
  return ids.filter(Boolean).join(' ') || undefined;
}

function RowNote({
  children,
  id,
  tone = 'error',
}: { children: ReactNode; id?: string | undefined; tone?: 'error' | 'warning' }) {
  return (
    <p
      id={id}
      className={
        tone === 'warning'
          ? 'flex items-start gap-1.5 text-amber-800 dark:text-amber-300'
          : 'flex items-start gap-1.5 text-rose-700 dark:text-rose-400'
      }
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}
