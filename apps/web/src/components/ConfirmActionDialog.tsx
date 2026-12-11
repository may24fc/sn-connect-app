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
import { type ReactNode, useLayoutEffect, useRef } from 'react';

interface ConfirmActionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /** Use `default` for neutral confirmations such as Publish; destructive actions keep the default. */
  confirmVariant?: 'destructive' | 'default';
  isPending?: boolean;
  onConfirm: () => void;
  className?: string;
}

/** Focus target when the control that opened the dialog is gone (for example a closed menu item). */
function focusFallback(): HTMLElement | null {
  const main = document.querySelector<HTMLElement>('main, [role="main"]');
  if (main && !main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
  return main;
}

export function ConfirmActionDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  confirmVariant = 'destructive',
  isPending = false,
  onConfirm,
  className = 'sm:max-w-[520px]',
}: ConfirmActionDialogProps): ReactNode {
  // Controlled dialogs have no DialogTrigger, so remember the invoking control ourselves.
  // A layout effect runs before Radix moves focus into the dialog.
  const invokerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) {
      invokerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (isPending && !nextOpen) {
          return;
        }

        onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className={className}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const invoker = invokerRef.current;
          const target =
            invoker?.isConnected && invoker !== document.body ? invoker : focusFallback();
          target?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
            {cancelLabel}
          </Button>
          <Button variant={confirmVariant} onClick={onConfirm} disabled={isPending}>
            {isPending ? 'Working...' : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
