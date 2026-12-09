'use client';

import { Button, DialogFooter } from '@hr-portal/ui';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';

export function UhpImportAlert({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" className="flex items-center gap-1.5 text-sm text-rose-700 dark:text-rose-400">
      <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
      {message}
    </p>
  );
}

export function UhpImportFooter({
  rowCount,
  toImport,
  held,
  checking,
  committing,
  recheckDisabled,
  confirmDisabled,
  closeDisabled,
  hasUnconfirmed,
  onRecheck,
  onClose,
  onConfirm,
}: {
  rowCount: number;
  toImport: number;
  /** Rows waiting for the user to choose their action again; neither saved nor skipped. */
  held: number;
  checking: boolean;
  committing: boolean;
  recheckDisabled: boolean;
  confirmDisabled: boolean;
  closeDisabled: boolean;
  hasUnconfirmed: boolean;
  onRecheck: () => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const toSkip = rowCount - toImport - held;
  let confirmLabel = 'Import contacts';
  if (toImport) confirmLabel = `Import ${toImport} contact${toImport === 1 ? '' : 's'}`;
  else if (rowCount && !held) confirmLabel = `Skip ${rowCount} contact${rowCount === 1 ? '' : 's'}`;
  return (
    <DialogFooter className="gap-2 sm:items-center sm:space-x-0">
      {rowCount > 0 && (
        <p className="text-xs text-muted-foreground sm:mr-auto" aria-live="polite">
          {toImport} to save, {toSkip} to skip
          {held > 0 && (
            <span className="text-rose-700 dark:text-rose-400" data-testid="uhp-import-held">
              {' · '}
              {held} contact{held === 1 ? ' needs' : 's need'} a decision
            </span>
          )}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        data-testid="uhp-import-recheck"
        disabled={recheckDisabled}
        onClick={onRecheck}
      >
        {checking ? (
          <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
        ) : (
          <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
        )}
        Re-check
      </Button>
      <Button type="button" variant="outline" disabled={closeDisabled} onClick={onClose}>
        {hasUnconfirmed ? 'Cancel' : 'Close'}
      </Button>
      <Button
        type="button"
        data-testid="uhp-import-confirm"
        disabled={confirmDisabled}
        onClick={onConfirm}
      >
        {committing && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
        {confirmLabel}
      </Button>
    </DialogFooter>
  );
}
