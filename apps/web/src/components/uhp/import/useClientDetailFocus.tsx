'use client';

import { type ReactElement, useCallback, useRef } from 'react';

/** Where an Open existing click came from: the button, and the review row it sits in. */
export type UhpImportDetailOrigin = { opener: HTMLElement; clientKey: string };

function tryFocus(element: HTMLElement | null): boolean {
  if (!element?.isConnected) return false;
  if ('disabled' in element && element.disabled === true) return false;
  element.focus();
  return document.activeElement === element;
}

/**
 * Where focus goes when client details close: the Open existing button if it is still there;
 * otherwise its row's action Select, then its name field; otherwise (the row left the grid)
 * the result heading, then the dialog itself. Never `body`.
 */
function returnFocus(origin: UhpImportDetailOrigin, anchor: HTMLElement | null) {
  const prefix = `uhp-import-${origin.clientKey}`;
  const candidates = [
    () => origin.opener,
    () => document.getElementById(`${prefix}-action`),
    () => document.getElementById(`${prefix}-name`),
    () => document.getElementById('uhp-import-result-title'),
    () => anchor?.closest<HTMLElement>('[role="dialog"]') ?? null,
  ];
  for (const candidate of candidates) if (tryFocus(candidate())) return;
}

/**
 * Open existing opens the page's client detail dialog, which returns focus to whatever was
 * focused when it opened. While it is open, a re-check, a commit result or a conflict can
 * remove the button that opened it (plan §13.4, follow-up 2). So focus first moves to a
 * stable, visually hidden anchor that lives as long as this dialog; when details return focus
 * to it, the anchor forwards focus to the best element still on screen.
 */
export function useClientDetailFocus(onOpenClient: (clientId: string) => void): {
  anchor: ReactElement;
  openClient: (clientId: string, origin: UhpImportDetailOrigin) => void;
} {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const originRef = useRef<UhpImportDetailOrigin | null>(null);

  const openClient = useCallback(
    (clientId: string, origin: UhpImportDetailOrigin) => {
      // Focus the anchor before arming it, so this focus does not bounce straight back.
      originRef.current = null;
      anchorRef.current?.focus();
      originRef.current = origin;
      onOpenClient(clientId);
    },
    [onOpenClient]
  );

  const handleFocus = useCallback(() => {
    const origin = originRef.current;
    if (!origin) return;
    originRef.current = null;
    returnFocus(origin, anchorRef.current);
  }, []);

  const anchor = (
    <span
      ref={anchorRef}
      tabIndex={-1}
      className="sr-only"
      data-testid="uhp-import-focus-anchor"
      onFocus={handleFocus}
    />
  );
  return { anchor, openClient };
}
