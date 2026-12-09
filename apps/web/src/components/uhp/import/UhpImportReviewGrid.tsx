'use client';

import {
  UHP_IMPORT_CHOICE_LABELS,
  type UhpImportField,
  type UhpImportFieldEdit,
  type UhpImportRowChoice,
  uhpImportChoiceOptions,
  uhpImportConflictMessage,
  uhpImportRowProblem,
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
import { AlertTriangle, ExternalLink, Info, Loader2 } from 'lucide-react';
import type { ReactNode } from 'react';
import type { UhpImportRow } from './types';

// Desktop columns: Action, Name, Phone, Email, Match, Screenshot (plan §12.3).
const GRID =
  'md:grid md:grid-cols-[10rem_minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.4fr)_6.5rem] md:items-start md:gap-3';

const FIELD_LABELS: Record<UhpImportField, string> = {
  name: 'Name',
  phone: 'Phone',
  email: 'Email',
};

type RowHandlers = {
  onEdit: (clientKey: string, edit: UhpImportFieldEdit) => void;
  onChoice: (clientKey: string, choice: UhpImportRowChoice) => void;
  onTarget: (clientKey: string, targetClientId: string) => void;
  onOpenClient: (clientId: string) => void;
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
  return (
    <div className="rounded-lg md:border">
      <div
        className={`hidden rounded-t-lg px-3 py-2 ${GRID} ${tableHeaderClassName} ${tableHeadTextClassName}`}
        aria-hidden="true"
      >
        <span>Action</span>
        <span>Name</span>
        <span>Phone</span>
        <span>Email</span>
        <span>Match</span>
        <span>Screenshot</span>
      </div>
      <ul className="space-y-3 md:space-y-0" aria-label="Contacts to review">
        {rows.map((row) => (
          <ReviewRow
            key={row.clientKey}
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
      </ul>
    </div>
  );
}

function ReviewRow({
  row,
  number,
  duplicateOfNumber,
  checking,
  disabled,
  onEdit,
  onChoice,
  onTarget,
  onOpenClient,
}: RowHandlers & {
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
  const matches = row.match?.matches ?? [];

  return (
    <li
      data-testid="uhp-import-row"
      data-choice={row.choice}
      data-decision-needed={row.decisionNeeded ? 'true' : undefined}
      data-check-state={row.checkState}
      className="space-y-3 rounded-lg border p-3 md:space-y-0 md:rounded-none md:border-0 md:border-b md:last:border-b-0"
      aria-label={`Contact ${number}`}
    >
      <div className={`space-y-3 md:space-y-0 ${GRID}`}>
        <div className="space-y-1">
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
              aria-describedby={row.decisionNeeded ? `${idPrefix}-decision` : undefined}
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
                <SelectTrigger id={`${idPrefix}-target`}>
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
            onChange={(value) => onEdit(row.clientKey, { [field]: value })}
          />
        ))}
        <div className="space-y-1 text-sm">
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
                    onClick={() => onOpenClient(match.id)}
                    aria-label={`Open existing client ${match.name}`}
                  >
                    <ExternalLink className="mr-1 h-3 w-3" aria-hidden="true" />
                    Open existing
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="order-first md:order-none">
          {/* Object URL of the screenshot in browser memory; revoked when the dialog closes. */}
          <img
            src={row.previewUrl}
            alt={`Screenshot for contact ${number}`}
            className="h-16 w-16 rounded-md border object-cover"
          />
        </div>
      </div>
      {(row.conflict || rowNote) && (
        <div className="mt-2 space-y-1 text-sm">
          {row.conflict && (
            <RowNote>Not saved: {uhpImportConflictMessage(row.conflict.reason)}</RowNote>
          )}
          {rowNote && <RowNote>{rowNote}</RowNote>}
        </div>
      )}
    </li>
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
  onChange: (value: string) => void;
}) {
  const hintId = `${id}-hint`;
  return (
    <div className="space-y-1">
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
        aria-describedby={lowConfidence ? hintId : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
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

function RowNote({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p id={id} className="flex items-start gap-1.5 text-rose-700 dark:text-rose-400">
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}
