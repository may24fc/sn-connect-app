/**
 * Review r5 (owner decision 2026-12-13: fail-closed rules): the closed class of negators, shared
 * by the catalog rules (`intent.ts`: a negated message is never a catalog) and R8 (`turn.ts`: a
 * negator in a rewrite is grounded only by the user's own words). The eval uses the same code.
 */
export const NEGATORS: ReadonlySet<string> = new Set([
  'not',
  'no',
  'never',
  'neither',
  'nor',
  'none',
  'nobody',
  'nothing',
  'nowhere',
  'without',
  'cannot',
]);

/**
 * Negative contractions as words: "can't"/"cannot" → "can not", "won't" → "will not", any other
 * "n't" → " not" (curly apostrophes folded first). Expects lower-case text.
 */
export function foldNegations(text: string): string {
  return text
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\bcan't\b|\bcannot\b/g, 'can not')
    .replace(/\bwon't\b/g, 'will not')
    .replace(/n't\b/g, ' not');
}

/** Whether the text contains any negator, anywhere ("n't" included). */
export function hasNegation(text: string): boolean {
  const words = foldNegations(text.normalize('NFKC').toLowerCase()).match(/[\p{L}\p{N}]+/gu);
  return (words ?? []).some((word) => NEGATORS.has(word));
}
