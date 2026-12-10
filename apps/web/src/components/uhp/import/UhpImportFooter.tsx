'use client';

import type { UhpImportFooterReason } from '@/lib/uhp-import-client';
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
  reason,
  onShowReason,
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
  /** Why Confirm is disabled (problem) or what still needs a look (email, Confirm enabled). */
  reason: UhpImportFooterReason | null;
  /** Scrolls to and focuses the row the reason is about. */
  onShowReason: (reason: UhpImportFooterReason) => void;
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
        <div className="space-y-1 sm:mr-auto">
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {toImport} to save, {toSkip} to skip
            {held > 0 && (
              <span className="text-rose-700 dark:text-rose-400" data-testid="uhp-import-held">
                {' · '}
                {held} contact{held === 1 ? ' needs' : 's need'} a decision
              </span>
            )}
          </p>
          {reason && (
            <p
              className={`flex flex-wrap items-center gap-x-1 text-xs ${
                reason.kind === 'problem'
                  ? 'text-rose-700 dark:text-rose-400'
                  : 'text-amber-800 dark:text-amber-300'
              }`}
              data-testid="uhp-import-footer-reason"
              data-reason-kind={reason.kind}
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {reason.text}
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto p-0 text-xs"
                data-testid="uhp-import-footer-show"
                onClick={() => onShowReason(reason)}
              >
                Show
              </Button>
            </p>
          )}
        </div>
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
