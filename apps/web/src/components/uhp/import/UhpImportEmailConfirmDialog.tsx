'use client';

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@hr-portal/ui';
import { useEffect, useRef } from 'react';

/**
 * Soft-validation prompt: Confirm stays enabled while emails still look invalid, and this asks
 * once with a summary of what will be saved. Built like `UhpImportDiscardDialog` (a nested
 * `Dialog` with no Radix trigger), so Cancel returns focus to the button that opened it. Import
 * is the primary action here, so unlike `ConfirmActionDialog` it is not styled as destructive.
 */
export function UhpImportEmailConfirmDialog({
  open,
  returnFocusTo,
  summary,
  onCancel,
  onImport,
}: {
  open: boolean;
  /** The element focused when the prompt opened (the footer's Import button). */
  returnFocusTo: HTMLElement | null;
  /** From `uhpImportEmailConfirmation`. */
  summary: string;
  onCancel: () => void;
  onImport: () => void;
}) {
  // Kept while open: the prop is cleared when the prompt closes, before Radix asks where
  // focus should go.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) returnFocusRef.current = returnFocusTo;
  }, [open, returnFocusTo]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent
        className="sm:max-w-[520px]"
        data-testid="uhp-import-email-confirm"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = returnFocusRef.current;
          if (target?.isConnected) target.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Import with invalid emails?</DialogTitle>
          <DialogDescription>{summary}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            data-testid="uhp-import-email-confirm-cancel"
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button data-testid="uhp-import-email-confirm-import" onClick={onImport}>
            Import
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
