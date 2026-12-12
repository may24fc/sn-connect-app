import type { LangWatchSpan } from 'langwatch/observability';
import { sanitizeErrorForTrace } from './trace-content';

/** Records a caught error on a span. With content capture off only a fixed message is recorded. */
export function recordTraceException(
  span: LangWatchSpan,
  error: unknown,
  captureContent: boolean
): void {
  const safe = sanitizeErrorForTrace(error, captureContent);
  span.recordException(safe instanceof Error ? safe : new Error(String(safe)));
}
