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
 * The discard prompt, built like `ConfirmActionDialog` but with focus handling: it has no
 * Radix trigger, so on "Keep reviewing" focus goes back to whatever opened it. On "Discard"
 * the whole import closes and the page's trigger takes focus instead.
 */
export function UhpImportDiscardDialog({
  open,
  returnFocusTo,
  onKeepReviewing,
  onDiscard,
}: {
  open: boolean;
  /** The element focused when the prompt opened (a footer button, or the dialog itself). */
  returnFocusTo: HTMLElement | null;
  onKeepReviewing: () => void;
  onDiscard: () => void;
}) {
  const discardingRef = useRef(false);
  // Kept while open: the prop is cleared when the prompt closes, before Radix asks where
  // focus should go.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    returnFocusRef.current = returnFocusTo;
    discardingRef.current = false;
  }, [open, returnFocusTo]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onKeepReviewing();
      }}
    >
      <DialogContent
        className="sm:max-w-[520px]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = returnFocusRef.current;
          if (!discardingRef.current && target?.isConnected) target.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Discard unconfirmed contacts?</DialogTitle>
          <DialogDescription>
            The contacts you have not confirmed will be lost. Clients this import already saved stay
            saved.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onKeepReviewing}>
            Keep reviewing
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              discardingRef.current = true;
              onDiscard();
            }}
          >
            Discard
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
