/**
 * The reflection period a unified thread answers over. It is stored on the thread the first time
 * a reflection question links an Insights conversation (or when the thread is created with one),
 * and later turns reuse it. Before that it is unset, and each turn falls back to the request's
 * values or the defaults below.
 */

/** Months of reflections a turn reads when neither the thread nor the request sets it. */
export const DEFAULT_REFLECTION_MONTHS_BACK = 3;

export interface ReflectionPeriod {
  periodKey: string;
  monthsBack: number;
}

/**
 * The thread's effective, stored period for read-only display, or `null` while it is unset (the
 * next reflection question will choose it). A stored period without a stored `months_back` is
 * read with the default, which is what a turn uses.
 */
export function storedReflectionPeriod(row: {
  period_key?: string | null;
  months_back?: number | null;
}): ReflectionPeriod | null {
  if (!row.period_key) return null;
  return {
    periodKey: row.period_key,
    monthsBack: row.months_back ?? DEFAULT_REFLECTION_MONTHS_BACK,
  };
}
