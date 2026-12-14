// Rule 13: the judge-debug analyser reads only confined, schema-checked input and prints fixed
// messages. No model calls, no database; the CLI is spawned only to see it refuse.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDebugEntries } from './analyse-judge-debug';
import * as checkpoint from './checkpoint';
import { judgeDebugEntry } from './checkpoint';
import { confinePath, judgeDebugEntrySchema } from './checkpoint-schema';
import type { JudgeVerdict } from './judge';
import type { JudgeInput } from './judge-prompt';

const SECRET_PATH_MARKER = 'private_path_marker_plain_words';
const TS = '2026-12-14T12-00-00-000Z';
const HASH64 = 'a'.repeat(64);
const HASH16 = 'b'.repeat(16);

const input: JudgeInput = {
  question: 'Which vendor was chosen?',
  answer: 'Umberfield Joinery was chosen [1].',
  sources: [{ n: 1, title: 'Weekly Ops Huddle', text: 'Umberfield Joinery was chosen.' }],
  requiredFacts: [],
  expect: 'answer',
};
const verdict: JudgeVerdict = {
  claims: [
    {
      text: 'Umberfield Joinery was chosen.',
      kind: 'content',
      markers: [1],
      verdict: 'supported',
      evidenceSource: 1,
      evidenceQuote: 'Umberfield Joinery was chosen',
    },
  ],
  requiredFacts: [],
  addressesQuestion: true,
  outcome: 'answered',
};
const debug = () =>
  judgeDebugEntry({ questionId: 'q1', stepIndex: 0, type: 'lookup' }, input, [verdict], null);

const meta = (over: Record<string, unknown> = {}) => ({
  version: 2,
  ts: TS,
  lockHash: HASH64,
  manifestHash: HASH16,
  judgeFingerprint: HASH16,
  judgeRuns: 1,
  debugText: true,
  corpusSource: 'fictional',
  questionIds: ['q1'],
  questionSetHash: HASH16,
  ...over,
});
const judgeLine = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    key: 'q1#0',
    answerHash: HASH16,
    summary: { error: null },
    debug: debug(),
    ...over,
  });

let root = '';
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});
const scratch = () => {
  root = mkdtempSync(path.join(tmpdir(), 'ragbench-analyser-'));
  return root;
};
/** A checkpoint directory inside the scratch dir. */
const place = (
  dir: string,
  opts: { name?: string; meta?: unknown; lines?: string; rawMeta?: string } = {}
) => {
  const cp = path.join(dir, opts.name ?? `checkpoint-${TS}`);
  mkdirSync(cp, { recursive: true });
  writeFileSync(path.join(cp, 'meta.json'), opts.rawMeta ?? JSON.stringify(opts.meta ?? meta()));
  writeFileSync(path.join(cp, 'judge.jsonl'), opts.lines ?? `${judgeLine()}\n`);
  return cp;
};
const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('should have refused');
};

describe('loadDebugEntries accepts a confined, valid checkpoint (rule 13)', () => {
  it('loads a fictional --debug-text checkpoint directory under the scratch dir', () => {
    const dir = scratch();
    const entries = loadDebugEntries(place(dir), dir);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.questionId).toBe('q1');
  });

  it('the last line wins per key, and a torn LAST line is skipped', () => {
    const dir = scratch();
    const first = judgeLine();
    const second = judgeLine({ debug: { ...debug(), stepIndex: 3 } });
    const cp = place(dir, { lines: `${first}\n${second}\n{"key":"q2#0","answ` });
    const entries = loadDebugEntries(cp, dir);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.stepIndex).toBe(3);
  });

  it('loads a judge-debug-<ts>.json file that is an array of records', () => {
    const dir = scratch();
    const file = path.join(dir, `judge-debug-${TS}.json`);
    writeFileSync(file, JSON.stringify([debug(), debug()]));
    expect(loadDebugEntries(file, dir)).toHaveLength(2);
  });

  it('defaults the scratch dir to <cwd>/scratch (a temp path is refused without it)', () => {
    const dir = scratch();
    expect(() => loadDebugEntries(place(dir))).toThrow(/path refused/);
  });
});

describe('loadDebugEntries refuses unconfined input (rule 13)', () => {
  it('refuses a path outside the scratch dir, a parent, and a dot-dot escape', () => {
    const dir = scratch();
    const outside = mkdtempSync(path.join(tmpdir(), 'ragbench-analyser-out-'));
    try {
      const cp = place(outside);
      expect(refusal(() => loadDebugEntries(cp, dir))).toMatch(/^path refused/);
      expect(refusal(() => loadDebugEntries(path.dirname(dir), dir))).toMatch(/^path refused/);
      expect(
        refusal(() => loadDebugEntries(path.join(dir, '..', path.basename(outside)), dir))
      ).toMatch(/^path refused/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a path that reaches outside through a link or junction', (ctx) => {
    const dir = scratch();
    const outside = mkdtempSync(path.join(tmpdir(), 'ragbench-analyser-out-'));
    try {
      place(outside);
      try {
        symlinkSync(outside, path.join(dir, 'link'), 'junction');
      } catch {
        ctx.skip();
        return;
      }
      expect(
        refusal(() => loadDebugEntries(path.join(dir, 'link', `checkpoint-${TS}`), dir))
      ).toMatch(/^path refused/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a missing input with a fixed message that does not echo the path', () => {
    const dir = scratch();
    const message = refusal(() =>
      loadDebugEntries(path.join(dir, `checkpoint-${SECRET_PATH_MARKER}`), dir)
    );
    expect(message).toMatch(/^input refused/);
    expect(message).not.toContain(SECRET_PATH_MARKER);
  });
});

describe('loadDebugEntries refuses a bad directory or meta (rule 13)', () => {
  it('refuses a directory not named checkpoint-<ts>', () => {
    const dir = scratch();
    for (const name of ['other', 'checkpoint-', 'checkpoint-xyz', `checkpoint-${TS}-extra`]) {
      const cp = place(dir, { name });
      expect(
        refusal(() => loadDebugEntries(cp, dir)),
        name
      ).toMatch(/^input refused/);
    }
  });

  it('refuses invalid meta, another run, a real corpus and a text-free checkpoint', () => {
    const dir = scratch();
    const cases: Array<[string, Parameters<typeof place>[1]]> = [
      ['schema', { meta: meta({ lockHash: 'short' }) }],
      ['extra key', { meta: meta({ extra: 1 }) }],
      ['another ts', { meta: meta({ ts: '2026-12-14T12-00-00-999Z' }) }],
      ['real corpus', { meta: meta({ corpusSource: 'real' }) }],
      ['no debug text', { meta: meta({ debugText: false }) }],
    ];
    for (const [name, opts] of cases) {
      const cp = place(dir, opts);
      expect(
        refusal(() => loadDebugEntries(cp, dir)),
        name
      ).toMatch(/^input refused/);
    }
  });

  it('refuses meta that is not JSON with a fixed message: no content, no path', () => {
    const dir = scratch();
    const cp = place(dir, { rawMeta: `{${SECRET_PATH_MARKER}` });
    const message = refusal(() => loadDebugEntries(cp, dir));
    expect(message).toBe('input refused: checkpoint meta.json is not valid JSON');
    expect(message).not.toContain(SECRET_PATH_MARKER);
    expect(message).not.toContain(dir);
  });

  it('refuses a meta file that fails its schema with a fixed message', () => {
    const dir = scratch();
    const cp = place(dir, { meta: meta({ lockHash: SECRET_PATH_MARKER }) });
    const message = refusal(() => loadDebugEntries(cp, dir));
    expect(message).toMatch(/^input refused: checkpoint meta fails its schema/);
    expect(message).not.toContain(SECRET_PATH_MARKER);
  });

  it('refuses a checkpoint with no meta.json', () => {
    const dir = scratch();
    const cp = place(dir);
    rmSync(path.join(cp, 'meta.json'));
    expect(refusal(() => loadDebugEntries(cp, dir))).toBe(
      'input refused: checkpoint has no meta.json'
    );
  });
});

describe('loadDebugEntries refuses bad lines and records (rule 13)', () => {
  it('refuses an invalid JSON line that is not the last line', () => {
    const dir = scratch();
    const cp = place(dir, { lines: `{not json\n${judgeLine()}\n` });
    expect(refusal(() => loadDebugEntries(cp, dir))).toBe(
      'input refused: a line is not valid JSON'
    );
  });

  it('refuses a line that fails the judge-line schema', () => {
    const dir = scratch();
    for (const lines of [
      `${judgeLine({ key: 'no hash' })}\n`,
      `${judgeLine({ answerHash: 'xyz' })}\n`,
      `${judgeLine({ extra: true })}\n`,
      `${judgeLine({ summary: 'text' })}\n`,
    ]) {
      const cp = place(dir, { lines });
      expect(refusal(() => loadDebugEntries(cp, dir))).toMatch(/fails its schema/);
    }
  });

  it('refuses a debug record that fails the strict debug schema (enums and bounds)', () => {
    const dir = scratch();
    const base = debug();
    const bad = (mutate: (d: ReturnType<typeof debug>) => unknown) => {
      const copy = structuredClone(base);
      return judgeLine({ debug: mutate(copy) });
    };
    const variants: Array<[string, string]> = [
      [
        'verdict enum',
        bad((d) => ({
          ...d,
          runs: [{ ...d.runs[0], claims: [{ ...d.runs[0]?.claims[0], rawVerdict: 'maybe' }] }],
        })),
      ],
      [
        'kind enum',
        bad((d) => ({
          ...d,
          runs: [{ ...d.runs[0], claims: [{ ...d.runs[0]?.claims[0], kind: 'opinion' }] }],
        })),
      ],
      [
        'outcome enum',
        bad((d) => ({
          ...d,
          runs: [{ ...d.runs[0], raw: { ...d.runs[0]?.raw, outcome: 'shrugged' } }],
        })),
      ],
      [
        'fact enum',
        bad((d) => ({
          ...d,
          runs: [{ ...d.runs[0], raw: { ...d.runs[0]?.raw, requiredFacts: ['maybe'] } }],
        })),
      ],
      ['extra key', bad((d) => ({ ...d, extra: 1 }))],
      ['stepIndex bound', bad((d) => ({ ...d, stepIndex: 999 }))],
      [
        'over-long answer',
        bad((d) => ({ ...d, input: { ...d.input, answer: 'x'.repeat(200_001) } })),
      ],
      [
        'too many sources',
        bad((d) => ({
          ...d,
          input: {
            ...d.input,
            sources: Array.from({ length: 201 }, (_, n) => ({ n, title: 't', text: 'x' })),
          },
        })),
      ],
      ['expect enum', bad((d) => ({ ...d, input: { ...d.input, expect: 'maybe' } }))],
    ];
    for (const [name, lines] of variants) {
      const cp = place(dir, { lines: `${lines}\n` });
      expect(
        refusal(() => loadDebugEntries(cp, dir)),
        name
      ).toMatch(/fails its schema/);
    }
  });

  it('refuses a debug-text checkpoint with no debug records at all', () => {
    const dir = scratch();
    const cp = place(dir, { lines: `${judgeLine({ debug: null })}\n` });
    expect(refusal(() => loadDebugEntries(cp, dir))).toMatch(/--debug-text/);
  });
});

describe('loadDebugEntries refuses a bad judge-debug file (rule 13)', () => {
  it('refuses a file not named judge-debug-<ts>.json', () => {
    const dir = scratch();
    for (const name of ['notes.json', 'judge-debug.json', `judge-debug-${TS}.txt`, 'x.json']) {
      const file = path.join(dir, name);
      writeFileSync(file, JSON.stringify([debug()]));
      expect(
        refusal(() => loadDebugEntries(file, dir)),
        name
      ).toMatch(/judge-debug-<ts>\.json/);
    }
  });

  it('refuses a judge-debug file that is garbage, with a fixed message and no content', () => {
    const dir = scratch();
    const file = path.join(dir, `judge-debug-${TS}.json`);
    writeFileSync(file, `{${SECRET_PATH_MARKER}`);
    const message = refusal(() => loadDebugEntries(file, dir));
    expect(message).toBe('input refused: judge-debug file is not valid JSON');
    expect(message).not.toContain(SECRET_PATH_MARKER);
  });

  it('refuses a file that is not an array, or has an invalid record', () => {
    const dir = scratch();
    const file = path.join(dir, `judge-debug-${TS}.json`);
    writeFileSync(file, JSON.stringify({ entries: [debug()] }));
    expect(refusal(() => loadDebugEntries(file, dir))).toMatch(/array of records/);
    writeFileSync(file, JSON.stringify([{ ...debug(), extra: 1 }]));
    expect(refusal(() => loadDebugEntries(file, dir))).toMatch(/fails its schema/);
  });
});

describe('the schema split (rule 13)', () => {
  it('checkpoint.ts re-exports confinePath from checkpoint-schema.ts', () => {
    expect(checkpoint.confinePath).toBe(confinePath);
  });

  it('judgeDebugEntrySchema accepts what judgeDebugEntry produces', () => {
    expect(judgeDebugEntrySchema.safeParse(debug()).success).toBe(true);
    expect(judgeDebugEntrySchema.safeParse({ ...debug(), extra: 1 }).success).toBe(false);
  });
});

describe('the analyser CLI (rule 13)', () => {
  // Relative to the repo root: the checkout path may contain spaces, and the shell splits on them.
  const script = 'tests/eval/rag-bench/analyse-judge-debug.ts';
  const source = () => readFileSync(path.join(__dirname, 'analyse-judge-debug.ts'), 'utf8');
  const run = (args: Array<string>, env: Record<string, string>) =>
    spawnSync('pnpm', ['exec', 'tsx', script, ...args], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
      timeout: 120_000,
      shell: process.platform === 'win32',
      cwd: path.resolve(__dirname, '../../..'),
    });

  it('refuses --examples when CI is set, with a fixed message', () => {
    const out = run(['--examples', 'scratch/nowhere'], { CI: 'true' });
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/--examples is never allowed in CI/);
    expect(out.stdout).not.toMatch(/claim/);
  });

  it('prints a fixed message for a path outside scratch and never echoes it', () => {
    const out = run([`../${SECRET_PATH_MARKER}`], { CI: '' });
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/refused|unreadable/);
    expect(out.stderr).not.toContain(SECRET_PATH_MARKER);
    expect(out.stdout).not.toContain(SECRET_PATH_MARKER);
  });

  it('prints the library message for garbage meta, never echoing file content', () => {
    // The default scratch dir is <cwd>/scratch (gitignored); use a unique folder in it.
    const base = path.resolve(__dirname, '../../../scratch');
    const folder = path.join(base, `analyser-test-${process.pid}`);
    const cp = path.join(folder, `checkpoint-${TS}`);
    mkdirSync(cp, { recursive: true });
    try {
      writeFileSync(path.join(cp, 'meta.json'), `{${SECRET_PATH_MARKER} not json`);
      writeFileSync(path.join(cp, 'judge.jsonl'), '');
      const out = run([`scratch/analyser-test-${process.pid}/checkpoint-${TS}`], { CI: '' });
      expect(out.status).toBe(1);
      expect(out.stderr).toMatch(/^input refused: checkpoint meta\.json is not valid JSON/);
      expect(out.stderr).not.toContain(SECRET_PATH_MARKER);
      expect(out.stdout).not.toContain(SECRET_PATH_MARKER);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('only the --examples branch prints claim text (static)', () => {
    expect(source()).toMatch(/if \(examples && inCi\(\)\)/);
    expect(source()).toMatch(/\/\^\(input refused\|path refused\)\//);
  });
});
