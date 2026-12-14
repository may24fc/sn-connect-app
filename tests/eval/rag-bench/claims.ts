import { normalizeForQuote } from './quote';

/**
 * Where an uncited claim sits in the answer (pure; shared by `postCheck` and the offline
 * analyser): the answer sentence that best covers the claim, and whether it carries a `[n]`.
 */
export type UncitedClass =
  | 'no_matching_sentence'
  | 'sentence_has_marker_judge_missed'
  | 'sentence_uncited_in_answer'
  | 'absence_sentence_has_marker_judge_missed'
  | 'absence_sentence_uncited_in_answer';

/** Minimum share of the claim's words a sentence must hold to be its sentence. */
export const SENTENCE_MATCH_MIN = 0.4;

function loose(text: string): string {
  return normalizeForQuote(text)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function words(text: string): Set<string> {
  return new Set(
    loose(text)
      .split(' ')
      .filter((w) => w.length > 2)
  );
}

export function coverage(of: Set<string>, within: Set<string>): number {
  if (of.size === 0) return 0;
  return [...of].filter((w) => within.has(w)).length / of.size;
}

function sentences(answer: string): Array<string> {
  return answer.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim().length > 0);
}

export function classifyUncited(
  claim: { text: string; kind: 'content' | 'absence' },
  answer: string
): UncitedClass {
  const claimWords = words(claim.text);
  let best: string | null = null;
  let bestScore = -1;
  for (const sentence of sentences(answer)) {
    const score = coverage(claimWords, words(sentence));
    if (score > bestScore) {
      bestScore = score;
      best = sentence;
    }
  }
  if (best === null || bestScore < SENTENCE_MATCH_MIN) return 'no_matching_sentence';
  const cited = /\[\d+\]/.test(best);
  if (claim.kind === 'absence')
    return cited
      ? 'absence_sentence_has_marker_judge_missed'
      : 'absence_sentence_uncited_in_answer';
  return cited ? 'sentence_has_marker_judge_missed' : 'sentence_uncited_in_answer';
}
