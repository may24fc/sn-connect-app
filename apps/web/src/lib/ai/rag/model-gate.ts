import 'server-only';

/**
 * B2 (re-check): the final gate before any model request that carries meeting-note text.
 *
 * A turn yields to its consumer (sources, status, preface) and awaits other work (quota, map
 * batches) between the live gate and a model call. Any intermediate check can go stale in those
 * gaps. The guarantee is structural instead: the function that issues the request runs the gate
 * and, once it passes, starts the request in the same synchronous step, so nothing can await or
 * yield in between. Callers pass the request as a thunk, and the thunk must start the request
 * when called (for a stream, it calls `next()` once).
 */

export type ModelGate = () => Promise<boolean>;

export type Guarded<T> = { ok: true; value: T } | { ok: false };

export async function guardedModelCall<T>(
  gate: ModelGate | undefined,
  start: () => T
): Promise<Guarded<T>> {
  if (gate && !(await gate().catch(() => false))) return { ok: false };
  // No await, no yield: the request starts in the same step the gate's verdict arrives.
  return { ok: true, value: start() };
}
