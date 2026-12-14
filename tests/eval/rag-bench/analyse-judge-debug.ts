/**
 * Offline analysis of judge debug records (no model calls): classifies every claim the judge's
 * quote check downgraded and every uncited factual claim, to tell real answer defects from judge
 * or normalization artifacts.
 *
 *   pnpm eval:rag:bench:analyse <checkpoint-dir | judge-debug-<ts>.json> [--examples]
 *
 * Input exists only for a `--debug-text` run (fictional corpus, scratch). Prints counts per class;
 * `--examples` also prints a sample of claim text to the local terminal (fictional data only).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { JudgeDebugClaim, JudgeDebugEntry, JudgeLine } from './checkpoint';
import { normalizeForQuote } from './quote';

export type MismatchClass =
  | 'empty_quote'
  | 'no_or_bad_source'
  | 'no_or_bad_source_but_quote_exists'
  | 'quote_in_title'
  | 'quote_in_other_source'
  | 'unicode_folding'
  | 'ellipsis_joined'
  | 'punctuation_or_linebreak'
  | 'number_format'
  | 'paraphrase_close'
  | 'not_in_source';

export type UncitedClass =
  | 'no_matching_sentence'
  | 'sentence_has_marker_judge_missed'
  | 'sentence_uncited_in_answer'
  | 'absence_sentence_has_marker_judge_missed'
  | 'absence_sentence_uncited_in_answer';

/** Wider folding than `normalizeForQuote`: candidate artifacts a fix could absorb. */
function wide(text: string): string {
  return normalizeForQuote(
    text
      .replace(/[‚‛′´`]/g, "'")
      .replace(/[„‟″«»]/g, '"')
      .replace(/[‐‑‒―−]/g, '-')
      .replace(/[（［]/g, '(')
      .replace(/[）］]/g, ')')
      .replace(/[  ]/g, ' ')
  );
}

function loose(text: string): string {
  return normalizeForQuote(text)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Digit groups joined: "12 000" and "12,000" both read "12000". */
function digits(text: string): string {
  return loose(text).replace(/(\d) (?=\d{3}\b)/g, '$1');
}

function words(text: string): Set<string> {
  return new Set(
    loose(text)
      .split(' ')
      .filter((w) => w.length > 2)
  );
}

function coverage(of: Set<string>, within: Set<string>): number {
  if (of.size === 0) return 0;
  return [...of].filter((w) => within.has(w)).length / of.size;
}

type Source = JudgeDebugEntry['input']['sources'][number];

/** Why a downgraded claim's quote failed the substring check. Ordered: first match wins. */
export function classifyMismatch(
  claim: Pick<JudgeDebugClaim, 'evidenceQuote' | 'evidenceSource'>,
  sources: ReadonlyArray<Source>
): MismatchClass {
  const quote = claim.evidenceQuote;
  if (quote.trim() === '') return 'empty_quote';
  const q = normalizeForQuote(quote);
  const named = sources.find((s) => s.n === claim.evidenceSource);
  const inAny = sources.some((s) => normalizeForQuote(s.text).includes(q));
  if (!named) return inAny ? 'no_or_bad_source_but_quote_exists' : 'no_or_bad_source';
  const text = named.text;
  if (normalizeForQuote(named.title).includes(q)) return 'quote_in_title';
  if (inAny) return 'quote_in_other_source';
  if (wide(text).includes(wide(quote))) return 'unicode_folding';
  const parts = quote
    .split(/\.\.\.|…/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (
    parts.length > 1 &&
    parts.every((p) => normalizeForQuote(text).includes(normalizeForQuote(p)))
  )
    return 'ellipsis_joined';
  if (loose(text).includes(loose(quote))) return 'punctuation_or_linebreak';
  if (digits(text).includes(digits(quote))) return 'number_format';
  if (coverage(words(quote), words(text)) >= 0.8) return 'paraphrase_close';
  return 'not_in_source';
}

function sentences(answer: string): Array<string> {
  return answer.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim().length > 0);
}

/** Whether an uncited factual claim's sentence in the answer carries a `[n]` marker. */
export function classifyUncited(
  claim: Pick<JudgeDebugClaim, 'text' | 'kind'>,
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
  if (best === null || bestScore < 0.4) return 'no_matching_sentence';
  const cited = /\[\d+\]/.test(best);
  if (claim.kind === 'absence')
    return cited
      ? 'absence_sentence_has_marker_judge_missed'
      : 'absence_sentence_uncited_in_answer';
  return cited ? 'sentence_has_marker_judge_missed' : 'sentence_uncited_in_answer';
}

export interface Analysis {
  steps: number;
  claims: number;
  quoteDowngraded: number;
  uncitedFactual: number;
  mismatch: Partial<Record<MismatchClass, number>>;
  uncited: Partial<Record<UncitedClass, number>>;
  /** Uncited claims by class and checked verdict, e.g. `sentence_uncited_in_answer:supported`. */
  uncitedByVerdict: Record<string, number>;
}

/** Counts per class over every run of every judged step (text never leaves this function). */
export function analyse(entries: ReadonlyArray<JudgeDebugEntry>): Analysis {
  const out: Analysis = {
    steps: entries.length,
    claims: 0,
    quoteDowngraded: 0,
    uncitedFactual: 0,
    mismatch: {},
    uncited: {},
    uncitedByVerdict: {},
  };
  for (const entry of entries) {
    for (const run of entry.runs) {
      for (const claim of run.claims) {
        out.claims += 1;
        if (claim.quoteDowngraded) {
          out.quoteDowngraded += 1;
          const k = classifyMismatch(claim, entry.input.sources);
          out.mismatch[k] = (out.mismatch[k] ?? 0) + 1;
        }
        if (claim.uncitedFactual) {
          out.uncitedFactual += 1;
          const k = classifyUncited(claim, entry.input.answer);
          out.uncited[k] = (out.uncited[k] ?? 0) + 1;
          const v = `${k}:${claim.checkedVerdict ?? 'none'}`;
          out.uncitedByVerdict[v] = (out.uncitedByVerdict[v] ?? 0) + 1;
        }
      }
    }
  }
  return out;
}

/** Debug entries from a checkpoint directory (judge.jsonl) or a judge-debug-<ts>.json file. */
export function loadDebugEntries(target: string): Array<JudgeDebugEntry> {
  if (!existsSync(target)) throw new Error(`not found: ${target}`);
  if (statSync(target).isDirectory()) {
    const file = path.join(target, 'judge.jsonl');
    if (!existsSync(file)) throw new Error('checkpoint has no judge.jsonl');
    const byKey = new Map<string, JudgeDebugEntry>();
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      try {
        const parsed = JSON.parse(line) as JudgeLine;
        if (parsed.debug) byKey.set(parsed.key, parsed.debug);
      } catch {
        // A line cut short by a kill.
      }
    }
    if (byKey.size === 0)
      throw new Error('checkpoint has no judge debug records (it was not a --debug-text run)');
    return [...byKey.values()];
  }
  return JSON.parse(readFileSync(target, 'utf8')) as Array<JudgeDebugEntry>;
}

function main(argv: ReadonlyArray<string>): void {
  const target = argv.find((arg) => !arg.startsWith('--'));
  if (!target) {
    console.error(
      'usage: analyse-judge-debug <checkpoint-dir | judge-debug-<ts>.json> [--examples]'
    );
    process.exit(1);
  }
  const entries = loadDebugEntries(path.resolve(target));
  console.log(JSON.stringify(analyse(entries), null, 2));
  if (!argv.includes('--examples')) return;
  console.warn('--examples: claim TEXT below (fictional corpus, local terminal only)');
  let shown = 0;
  for (const entry of entries) {
    for (const run of entry.runs) {
      for (const claim of run.claims) {
        if (shown >= 60 || !(claim.quoteDowngraded || claim.uncitedFactual)) continue;
        shown += 1;
        console.log(
          JSON.stringify({
            id: `${entry.questionId}#${entry.stepIndex}`,
            class: claim.quoteDowngraded
              ? classifyMismatch(claim, entry.input.sources)
              : classifyUncited(claim, entry.input.answer),
            claim: claim.text,
            markers: claim.markers,
            evidenceSource: claim.evidenceSource,
            quote: claim.evidenceQuote,
            verdict: `${claim.rawVerdict}->${claim.checkedVerdict}`,
          })
        );
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
