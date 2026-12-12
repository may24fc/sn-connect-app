/**
 * Batches streamed text so React renders at most once per animation frame.
 *
 * The model can emit hundreds of small deltas a second. Applying each one as its own state update
 * re-renders the whole answer for every token; this collects the text that arrives between two
 * frames and hands it over once. `flush()` hands over what is waiting right away, so the ordering
 * of frames is kept: any non-text frame flushes first.
 */

export interface FrameScheduler {
  request(callback: () => void): number;
  cancel(handle: number): void;
}

/** `requestAnimationFrame`, or a ~60 Hz timer where it does not exist (server render, tests). */
export function browserFrameScheduler(): FrameScheduler {
  if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
    return {
      request: (callback) => requestAnimationFrame(() => callback()),
      cancel: (handle) => cancelAnimationFrame(handle),
    };
  }
  return {
    request: (callback) => setTimeout(callback, 16) as unknown as number,
    cancel: (handle) => clearTimeout(handle),
  };
}

export interface DeltaBatcher {
  /** Adds text; it is delivered on the next frame (or sooner, by `flush`). */
  push(text: string): void;
  /** Delivers any waiting text now and cancels the scheduled frame. */
  flush(): void;
  /** Drops waiting text and the scheduled frame (the stream was abandoned). */
  cancel(): void;
}

export function createDeltaBatcher(
  deliver: (text: string) => void,
  scheduler: FrameScheduler = browserFrameScheduler()
): DeltaBatcher {
  let buffer = '';
  let handle: number | null = null;

  const emit = () => {
    handle = null;
    if (!buffer) return;
    const text = buffer;
    buffer = '';
    deliver(text);
  };

  return {
    push(text) {
      if (!text) return;
      buffer += text;
      if (handle === null) handle = scheduler.request(emit);
    },
    flush() {
      if (handle !== null) {
        scheduler.cancel(handle);
        handle = null;
      }
      emit();
    },
    cancel() {
      if (handle !== null) scheduler.cancel(handle);
      handle = null;
      buffer = '';
    },
  };
}
