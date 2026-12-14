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

// ---------------------------------------------------------------------------
// Title-only evidence (F1): a quote taken from a source's TITLE proves which meeting or date,
// not a fact. It verifies a claim only when every content token of the claim is in that title.
// ---------------------------------------------------------------------------

/** Closed stopword list: grammar and meeting-framing words that carry no fact. */
export const TITLE_STOPWORDS: ReadonlySet<string> = new Set([
  'the',
  'a',
  'an',
  'of',
  'on',
  'in',
  'at',
  'to',
  'for',
  'from',
  'by',
  'and',
  'or',
  'was',
  'were',
  'is',
  'are',
  'be',
  'been',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'as',
  'with',
  'during',
  'held',
  'meeting',
  'notes',
  'note',
  'discussed',
  'mentioned',
  'recorded',
  'noted',
  'raised',
  'dated',
  'date',
  'took',
  'place',
  'session',
  'minutes',
]);

/**
 * Closed list of neutral source-listing words ("the sources include …", "titled …"). They say a
 * source exists, which its title shows. Relational and ordinal words (closest, latest, most,
 * recent, before, after, match, one) are deliberately NOT here: a title cannot prove ordering.
 */
export const TITLE_LISTING_WORDS: ReadonlySet<string> = new Set([
  'sources',
  'source',
  'include',
  'includes',
  'included',
  'provided',
  'titled',
  'title',
  'among',
  'related',
]);

/** Month names folded to three letters, applied to claim and title tokens alike. */
const MONTH_FOLD: Readonly<Record<string, string>> = {
  january: 'jan',
  february: 'feb',
  march: 'mar',
  april: 'apr',
  june: 'jun',
  july: 'jul',
  august: 'aug',
  september: 'sep',
  sept: 'sep',
  october: 'oct',
  november: 'nov',
  december: 'dec',
};

/** Normalized word tokens with months folded (no stopword filtering). */
export function foldedTokens(text: string): Array<string> {
  return (normalizeForQuote(text).match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => MONTH_FOLD[w] ?? w);
}

/** The claim's content tokens: folded tokens minus the closed stopword and listing lists. */
export function contentTokens(text: string): Array<string> {
  return foldedTokens(text).filter((w) => !(TITLE_STOPWORDS.has(w) || TITLE_LISTING_WORDS.has(w)));
}

/** Whether every content token of `claim` appears in `title` (both month-folded). */
export function titleCovers(claim: string, title: string): boolean {
  const inTitle = new Set(foldedTokens(title));
  const tokens = contentTokens(claim);
  return tokens.length > 0 && tokens.every((w) => inTitle.has(w));
}
