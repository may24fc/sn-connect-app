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
  /** Lets the caller choose where focus goes when the dialog closes (default: the trigger). */
  onCloseAutoFocus?: (event: Event) => void;
}

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Puts focus back where the user was. If the invoking control is gone or disabled (focus does not
 * land), use the nearest enabled focusable element around it, then `main`.
 */
function restoreFocus(invoker: HTMLElement | null): void {
  const landed = (element: HTMLElement | null | undefined): boolean => {
    element?.focus();
    return element !== null && element !== undefined && document.activeElement === element;
  };
  if (invoker?.isConnected && invoker !== document.body && landed(invoker)) return;
  for (let container = invoker?.parentElement; container; container = container.parentElement) {
    if (container === document.body) break;
    if (landed(container.querySelector<HTMLElement>(FOCUSABLE))) return;
  }
  const main = document.querySelector<HTMLElement>('main, [role="main"]');
  if (main && !main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
  landed(main);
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
  onCloseAutoFocus,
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
          // A caller can choose where focus goes; otherwise return it to the invoking control.
          if (onCloseAutoFocus) {
            onCloseAutoFocus(event);
            return;
          }
          event.preventDefault();
          restoreFocus(invokerRef.current);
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
