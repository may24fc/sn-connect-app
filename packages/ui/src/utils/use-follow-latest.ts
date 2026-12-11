'use client';

import * as React from 'react';

/** Within this many pixels of the bottom, the reader counts as following the latest line. */
export const FOLLOW_THRESHOLD_PX = 48;

export interface FollowLatest {
  /** Put on an empty element after the last message. */
  endRef: React.RefObject<HTMLDivElement | null>;
  /** Put on the scrolling message container. */
  onScroll: (event: React.UIEvent<HTMLElement>) => void;
  /**
   * Scrolls the end marker into view unless the reader has scrolled up. `force` scrolls
   * anyway and resumes following (use it when the reader sends a message or opens a thread).
   */
  scrollToLatest: (options?: { force?: boolean }) => void;
}

/**
 * Keeps a chat pinned to its newest line while the reader is at the bottom, and leaves the
 * view alone once they scroll up. Only an upward scroll away from the bottom stops
 * following: content growth and programmatic scrolls (which move down) never do.
 */
export function useFollowLatest(behavior: ScrollBehavior = 'auto'): FollowLatest {
  const endRef = React.useRef<HTMLDivElement | null>(null);
  const followingRef = React.useRef(true);
  const lastScrollTopRef = React.useRef(0);

  const onScroll = React.useCallback((event: React.UIEvent<HTMLElement>) => {
    const element = event.currentTarget;
    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distanceFromBottom <= FOLLOW_THRESHOLD_PX) {
      followingRef.current = true;
    } else if (element.scrollTop < lastScrollTopRef.current) {
      followingRef.current = false;
    }
    lastScrollTopRef.current = element.scrollTop;
  }, []);

  const scrollToLatest = React.useCallback(
    (options?: { force?: boolean }) => {
      if (options?.force) followingRef.current = true;
      if (!followingRef.current) return;
      endRef.current?.scrollIntoView({ block: 'end', behavior });
    },
    [behavior]
  );

  return { endRef, onScroll, scrollToLatest };
}
