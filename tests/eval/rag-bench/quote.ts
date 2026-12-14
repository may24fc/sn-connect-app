/**
 * Quote normalization for the judge's evidence check. Dependency-free so the offline analysis
 * script (`analyse-judge-debug.ts`, run with tsx) uses exactly what `postCheck` uses.
 */

/** For quote matching: lower case, one space, folded quotes, dashes and fullwidth brackets. */
export function normalizeForQuote(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/＜/g, '<')
    .replace(/＞/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}
