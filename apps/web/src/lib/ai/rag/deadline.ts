/**
 * S2: the route's `maxDuration` is 60 s. Generation stops here, which leaves about 8 s to store
 * the turn, write the audit row and close the stream before the platform kills the invocation.
 */
export const TURN_DEADLINE_MS = 52_000;
