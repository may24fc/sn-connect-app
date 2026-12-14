/**
 * Hang protection for the bench (run 9 stalled for two hours on one judge call that never
 * returned). Every model call, every turn step and the whole run get a deadline; a hang ends as a
 * labelled error, never as a stall.
 */

/** A deadline passed. `label` names what timed out (`judge`, `stream`, `intent`, `step`, ...). */
export class DeadlineError extends Error {
  readonly label: string;
  constructor(label: string) {
    super(`deadline: ${label}`);
    this.name = 'DeadlineError';
    this.label = label;
  }
}

/** Default per-attempt limit for one model call (plan amendment after run 9). */
export const CALL_TIMEOUT_MS = 240_000;
/** One turn step: room for intent, planner, map passes and the answer stream. */
export const STEP_TIMEOUT_MS = 900_000;
/** The whole run stops scheduling work and writes partial outputs after this. */
export const WALL_CLOCK_MS = 100 * 60_000;

/**
 * Runs `work` with an abort signal that fires after `ms` (or when `parent` aborts), and rejects
 * with `DeadlineError(label)` at that moment even if `work` ignores the signal: the caller is
 * released either way. A timer-based deadline, so fake timers can drive it in tests.
 */
export function withDeadline<T>(
  ms: number,
  label: string,
  work: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParent);
      fn();
    };
    const onParent = () => {
      controller.abort();
      finish(() => reject(new DeadlineError(label)));
    };
    const timer = setTimeout(() => {
      controller.abort();
      finish(() => reject(new DeadlineError(label)));
    }, ms);
    if (parent?.aborted) {
      onParent();
      return;
    }
    parent?.addEventListener('abort', onParent, { once: true });
    let pending: Promise<T>;
    try {
      pending = work(controller.signal);
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    pending.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    );
  });
}

/** Wraps a `(messages, { signal, ... })` model call with a per-call deadline. */
export function guardCall<M, O extends { signal: AbortSignal }, R>(
  call: (messages: M, options: O) => Promise<R>,
  ms: number,
  label: string
): (messages: M, options: O) => Promise<R> {
  return (messages, options) =>
    withDeadline(ms, label, (signal) => call(messages, { ...options, signal }), options.signal);
}

/**
 * Wraps a streaming call: the stream gets the deadline's signal, and each `next()` must arrive
 * within `ms` (an inactivity limit, so a long but live answer is not cut off).
 */
export function guardStream<O extends { signal?: AbortSignal }, E>(
  stream: (options: O) => AsyncGenerator<E>,
  ms: number,
  label: string
): (options: O) => AsyncGenerator<E> {
  return async function* guarded(options: O) {
    const controller = new AbortController();
    const parent = options.signal;
    const onParent = () => controller.abort();
    if (parent?.aborted) controller.abort();
    parent?.addEventListener('abort', onParent, { once: true });
    const inner = stream({ ...options, signal: controller.signal });
    try {
      while (true) {
        const next = await withDeadline(ms, label, () => inner.next(), controller.signal).catch(
          (error: unknown) => {
            controller.abort();
            throw error;
          }
        );
        if (next.done) return;
        yield next.value;
      }
    } finally {
      parent?.removeEventListener('abort', onParent);
      // Best effort: never await a generator that may itself be hung.
      void inner.return(undefined).catch(() => undefined);
    }
  };
}

/** Time kept back at the end of the wall clock to write partial outputs and the checkpoint. */
export const WRITE_RESERVE_MS = 3 * 60_000;

export interface WallClock {
  /** True once the budget (wall clock minus the write reserve) is spent: start nothing new. */
  expired: () => boolean;
  elapsedMs: () => number;
  /** Milliseconds of budget left for work (never negative). */
  remainingMs: () => number;
}

/**
 * The run's wall clock. `remainingMs()` is the WORK budget: `ms` minus the time spent minus
 * `reserveMs` (kept to write outputs), so every deadline derived from it ends before the writes.
 */
export function createWallClock(
  ms: number,
  now: () => number = Date.now,
  reserveMs = 0
): WallClock {
  const start = now();
  const remainingMs = () => Math.max(0, ms - reserveMs - (now() - start));
  return { expired: () => remainingMs() <= 0, elapsedMs: () => now() - start, remainingMs };
}

/** A per-attempt limit capped by the remaining budget (`remaining` absent = uncapped). */
export function capped(ms: number, remaining?: () => number): number {
  return remaining ? Math.max(0, Math.min(ms, remaining())) : ms;
}

/**
 * A small worker pool over `items` that stops taking new items once `shouldStop()` is true.
 * Results keep input order; an item never started is `undefined` (and counted in `skipped`).
 */
export async function poolUntil<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  work: (item: T, index: number) => Promise<R>,
  shouldStop: () => boolean = () => false
): Promise<{ results: Array<R | undefined>; skipped: number }> {
  const results: Array<R | undefined> = new Array(items.length);
  let next = 0;
  let skipped = 0;
  const lane = async () => {
    while (next < items.length) {
      if (shouldStop()) {
        skipped += items.length - next;
        next = items.length;
        return;
      }
      const index = next;
      next += 1;
      results[index] = await work(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, lane));
  return { results, skipped };
}
