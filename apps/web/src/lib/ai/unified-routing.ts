export type UnifiedContext = 'knowledge' | 'bsb' | 'performance';
export type RequestedContext = UnifiedContext | 'auto';

/** A page can request a specific context; otherwise keep routing deterministic. */
export function resolveUnifiedContext(
  message: string,
  requested: RequestedContext
): UnifiedContext {
  if (requested !== 'auto') return requested;
  if (/5\s*%|\b(?:five\s*percent|reflection insights|performance insights)\b/i.test(message)) {
    return 'performance';
  }
  if (
    /\b(?:bsb|business second brain|meeting (?:note|recording|transcript)|google meet|approved note)\b/i.test(
      message
    )
  ) {
    return 'bsb';
  }
  return 'knowledge';
}
