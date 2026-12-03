type LogLevel = 'info' | 'warn' | 'error';
type LogValue = string | number | boolean | null | undefined;

/**
 * Writes one structured JSON log line. Fields must stay free of PII, credentials,
 * record IDs, query values, and request bodies: use route templates, status codes,
 * error codes, counts, and durations only.
 */
export function logEvent(
  level: LogLevel,
  event: string,
  fields: Record<string, LogValue> = {}
): void {
  const line = JSON.stringify({ level, event, time: new Date().toISOString(), ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}
