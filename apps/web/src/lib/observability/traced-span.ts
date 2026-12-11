import type { LangWatchSpan, getLangWatchTracer } from 'langwatch/observability';
import { sanitizeErrorForTrace } from './trace-content';

export type LangWatchTracer = ReturnType<typeof getLangWatchTracer>;

/**
 * Runs `run` inside an active span. `withActiveSpan` copies a thrown error's message into the span
 * status and records the exception (message and stack) on its own. Provider and database errors
 * often echo the prompt or the rows, so with content capture off the error is replaced inside the
 * callback by one with a fixed message. Callers unwrap it with `unwrapTraceError`, so logs and
 * client responses are unchanged.
 */
export function withTracedSpan<T>(
  tracer: LangWatchTracer,
  name: string,
  captureContent: boolean,
  run: (span: LangWatchSpan) => Promise<T>
): Promise<T> {
  return tracer.withActiveSpan(name, async (span) => {
    try {
      return await run(span);
    } catch (error) {
      throw sanitizeErrorForTrace(error, captureContent);
    }
  });
}

/** Records a caught error on a span. With content capture off only a fixed message is recorded. */
export function recordTraceException(
  span: LangWatchSpan,
  error: unknown,
  captureContent: boolean
): void {
  const safe = sanitizeErrorForTrace(error, captureContent);
  span.recordException(safe instanceof Error ? safe : new Error(String(safe)));
}
