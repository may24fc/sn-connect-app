import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { groundingWords } from '@/lib/ai/rag/turn';
import { type ConversationContext, type MultiTurnCase, parseAnswerPrompt } from './harness';

/**
 * PR4 live run 2: `--debug-text` (opt-in, never in CI). The live report is metadata only; this
 * file carries the TEXT of each multi-turn step, for triage that the trace can't settle (an
 * ungrounded rewrite, an unsupported attendance answer). Every fixture is fictional, so the text
 * is too; it is still written only under the gitignored `scratch/`, and never by default.
 */
export interface DebugTextStep {
  caseId: string;
  /** 0-based step index. */
  step: number;
  message: string;
  /** The reply as shown (`outcome.text`). */
  reply: string;
  /** The answer the store recorded for this turn. */
  storedAnswer: string;
  /** The planner's rewrite (`standaloneQuery` of its last reply), when it sent one. */
  plannerRewrite: string | null;
  /** Per answer prompt (a turn may stream more than once): its rewrite block and question. */
  answerPrompts: Array<{
    rewrite: string | null;
    question: string;
    /**
     * Content words of the planner's rewrite (turn.ts `groundingWords`) found in neither this
     * prompt's questions nor its source bodies: what R8 would drop it for.
     */
    ungroundedWords: Array<string>;
  }>;
}

/** The env flag `scripts/ai/eval-rag-live.mjs` sets from `--debug-text`. */
export const DEBUG_TEXT_ENV = 'RAG_EVAL_DEBUG_TEXT';

/**
 * Whether this run writes the debug text file. Only `RAG_EVAL_DEBUG_TEXT=1` turns it on; in CI it
 * throws instead (a CI log or artifact must never carry it).
 */
export function debugTextEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  if (env[DEBUG_TEXT_ENV] !== '1') return false;
  if (env.CI !== undefined && env.CI !== '' && env.CI !== '0' && env.CI !== 'false') {
    throw new Error('--debug-text is never allowed in CI');
  }
  return true;
}

/**
 * The debug file's path: `<root>/scratch/eval/unified-rag/debug-<ts>.json`. Throws unless it is
 * inside `<root>/scratch/` and git ignores it (`isIgnored`, by default `git check-ignore`).
 */
export function debugTextPath(
  root: string,
  ranAt: string,
  isIgnored: (file: string) => boolean = (file) => gitIgnores(root, file)
): string {
  const file = path.resolve(root, 'scratch/eval/unified-rag', `debug-${stampOf(ranAt)}.json`);
  assertUnderScratch(root, file, isIgnored);
  return file;
}

export function assertUnderScratch(
  root: string,
  file: string,
  isIgnored: (file: string) => boolean = (target) => gitIgnores(root, target)
): void {
  const relative = path.relative(path.resolve(root, 'scratch'), path.resolve(file));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('debug text must be written under scratch/');
  }
  if (!isIgnored(file)) throw new Error('debug text path is not gitignored');
}

function stampOf(ranAt: string): string {
  return ranAt.replace(/[:.]/g, '-');
}

/** `git check-ignore` from the repo root (the path need not exist yet). */
function gitIgnores(root: string, file: string): boolean {
  const result = spawnSync('git', ['check-ignore', '-q', '--', file], {
    cwd: root,
    stdio: 'ignore',
  });
  return result.status === 0;
}

function plannerRewrite(output: unknown): string | null {
  if (typeof output !== 'object' || output === null || !('standaloneQuery' in output)) return null;
  const value = output.standaloneQuery;
  return typeof value === 'string' ? value : null;
}

/** One entry per multi-turn step that ran. */
export function multiTurnDebugText(
  cases: ReadonlyArray<MultiTurnCase>,
  contexts: ReadonlyMap<string, ConversationContext>
): Array<DebugTextStep> {
  return cases.flatMap((testCase) =>
    (contexts.get(testCase.id)?.runs ?? []).map((run, step) => {
      const rewrite = plannerRewrite(run.plannerOutputs.at(-1));
      const answerPrompts = run.calls.flatMap((call) => {
        const parsed = call.kind === 'stream' ? parseAnswerPrompt(call.text) : null;
        if (!parsed) return [];
        const available = groundingWords(
          [parsed.question, ...parsed.history, ...parsed.headers.map((h) => h.body)].join('\n')
        );
        const ungroundedWords = rewrite
          ? [...groundingWords(rewrite)].filter((word) => !available.has(word))
          : [];
        return [{ rewrite: parsed.rewrite, question: parsed.question, ungroundedWords }];
      });
      return {
        caseId: testCase.id,
        step,
        message: run.step.message,
        reply: run.outcome.text,
        storedAnswer: run.stored.answer,
        plannerRewrite: rewrite,
        answerPrompts,
      };
    })
  );
}
