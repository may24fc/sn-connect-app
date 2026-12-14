// Review round 2, group 1 (B1, B5, B6, S1, S5, S6): the post-flight text policy, resume
// compatibility and the stored manifest, exclusive and confined checkpoint files, input-bound
// rescoring, torn-tail repair and the frozen text decision. Fictional fixtures; a temp directory;
// no database, no model.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CheckpointMeta,
  DebugTextRefused,
  type JudgeLine,
  type LoadedCheckpoint,
  SCORING_VERSION,
  assertTextAllowed,
  checkpointDir,
  confinePath,
  confirmTextPolicy,
  incompatibleResumeMessage,
  judgeDebugEntry,
  judgeInputHash,
  loadCheckpoint,
  manifestHash,
  openCheckpoint,
  repairTornTail,
  rescoreJudgement,
  resolveTextPolicy,
  resumeIncompatibilities,
  writeTextArtifact,
} from './checkpoint';
import type { JudgeVerdict } from './judge';
import type { JudgeInput } from './judge-prompt';
import type { SeedManifest } from './local-db';
import type { JudgeSummary } from './report';
import type { StepEvidence } from './runner';

const HASH64 = 'a'.repeat(64);
const OTHER64 = 'b'.repeat(64);
const HASH16 = 'c'.repeat(16);
const TS = '2026-12-14T13-00-00-000Z';
const BENCH_SOURCE = readFileSync(path.join(__dirname, 'bench.eval.ts'), 'utf8');

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});
const fresh = () => {
  dir = mkdtempSync(path.join(tmpdir(), 'ragbench-round2-'));
  return dir;
};

const allowedPolicy = () =>
  resolveTextPolicy({
    requested: true,
    launched: true,
    ci: false,
    corpusSource: 'fictional',
    foreignSources: 0,
  });

const manifest = (over: Partial<SeedManifest> = {}): SeedManifest => ({
  lockHash: HASH64,
  notes: {
    'ops-huddle:2026-05-11': {
      id: '11111111-1111-4111-8111-111111111111',
      driveFileId: 'ragbench-aaaaaaaa-ops-huddle:2026-05-11',
      version: '2026-05-11T16:00:00+00:00',
      revision: 1,
    },
  },
  documents: { 'doc:handbook': { id: '33333333-3333-4333-8333-333333333333' } },
  ...over,
});
const meta = (over: Partial<CheckpointMeta> = {}): CheckpointMeta => ({
  version: 2,
  ts: TS,
  lockHash: HASH64,
  manifestHash: manifestHash(manifest()),
  judgeFingerprint: HASH16,
  judgeRuns: 1,
  debugText: false,
  corpusSource: 'fictional',
  questionIds: ['q1'],
  questionSetHash: HASH16,
  scoringVersion: SCORING_VERSION,
  ...over,
});
const stub = (over: Record<string, unknown> = {}) => ({ error: null, ...over }) as StepEvidence;
const summary = (over: Partial<JudgeSummary> = {}): JudgeSummary => ({
  error: null,
  outcome: 'answered',
  addressesQuestion: true,
  claims: 1,
  faithfulness: 1,
  contradictedClaims: 0,
  uncitedFactualClaims: 0,
  uncitedContentClaims: 0,
  unclassifiedUncited: 0,
  quoteMismatch: 0,
  titleOnlyEvidence: 0,
  markerErrors: 0,
  requiredFacts: [],
  correctness: null,
  runsAgree: null,
  ...over,
});
const input: JudgeInput = {
  question: 'q',
  answer: 'The budget was approved [1].',
  sources: [{ n: 1, title: 'Finance sync', text: 'The budget was approved by the committee.' }],
  requiredFacts: [],
  expect: 'answer',
};
const verdict: JudgeVerdict = {
  claims: [
    {
      text: 'The budget was approved.',
      kind: 'content',
      markers: [1],
      verdict: 'supported',
      evidenceSource: 1,
      evidenceQuote: 'The budget was approved',
    },
  ],
  requiredFacts: [],
  addressesQuestion: true,
  outcome: 'answered',
};
const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('should have refused');
};

describe('B1: confirmTextPolicy is the post-flight check', () => {
  it('zero foreign sources after the run keeps the policy', () => {
    const policy = allowedPolicy();
    confirmTextPolicy(policy, 0);
    expect(() => assertTextAllowed(policy)).not.toThrow();
    expect(policy.allowed).toBe(true);
  });

  it.each([1, 2, 500])('%i foreign sources after the run revokes the policy', (count) => {
    const policy = allowedPolicy();
    confirmTextPolicy(policy, count);
    expect(() => assertTextAllowed(policy)).toThrow(DebugTextRefused);
  });

  it('a revoked policy refuses writeTextArtifact and a new text checkpoint', () => {
    const base = fresh();
    const policy = allowedPolicy();
    // Before: allowed.
    expect(writeTextArtifact(policy, base, 'before.json', { a: 1 })).toContain('before.json');
    confirmTextPolicy(policy, 1);
    expect(() => writeTextArtifact(policy, base, 'after.json', { a: 1 })).toThrow(DebugTextRefused);
    expect(existsSync(path.join(base, 'after.json'))).toBe(false);
    expect(() => openCheckpoint(base, meta({ debugText: true }), false, policy)).toThrow(
      DebugTextRefused
    );
  });

  it('revoking one policy leaves another run policy alone', () => {
    const first = allowedPolicy();
    const second = allowedPolicy();
    confirmTextPolicy(first, 3);
    expect(() => assertTextAllowed(second)).not.toThrow();
  });

  it('bench.eval.ts re-checks foreign sources before the calibration read and the report (static)', () => {
    const calls = [...BENCH_SOURCE.matchAll(/foreignEligibleSources\(db\.admin, committed\)/g)];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const second = calls[1]?.index ?? -1;
    expect(second).toBeGreaterThan(calls[0]?.index ?? 0);
    expect(second).toBeLessThan(BENCH_SOURCE.indexOf('latestCalibration(PATHS'));
    expect(second).toBeLessThan(BENCH_SOURCE.indexOf('buildReport({'));
    expect(second).toBeLessThan(BENCH_SOURCE.indexOf('writeJson(PATHS, `run-'));
    expect(BENCH_SOURCE).toMatch(/confirmTextPolicy\(textPolicy, /);
  });

  it('the baseline refusal uses the WORSE of the before and after counts (static)', () => {
    expect(BENCH_SOURCE).toMatch(/Math\.max\(foreign, foreignAfter\.notes\)/);
    expect(BENCH_SOURCE).toMatch(/Math\.max\(foreignSources\.documents, foreignAfter\.documents\)/);
    expect(BENCH_SOURCE).toMatch(/foreign: foreignNotes,\s*foreignDocuments,/);
    expect(BENCH_SOURCE).toMatch(/foreignEligibleNotes: foreignNotes,/);
  });
});

describe('B5: a plain resume refuses an incompatible checkpoint', () => {
  const judgeLine = (over: Partial<JudgeLine> = {}): JudgeLine => ({
    key: 'q1#0',
    answerHash: HASH16,
    inputHash: HASH16,
    summary: summary(),
    debug: null,
    ...over,
  });
  const loaded = (over: Partial<LoadedCheckpoint> = {}): LoadedCheckpoint => ({
    meta: meta(),
    questions: new Map([['q1', [stub({ searches: [{ seq: 1 }] })]]]),
    judged: new Map([['q1#0', judgeLine()]]),
    manifest: manifest(),
    ...over,
  });

  it('a current checkpoint is compatible', () => {
    expect(resumeIncompatibilities(loaded())).toEqual([]);
  });

  it('legacy_meta: a v1 meta', () => {
    const v1 = { ...meta({ version: 1 }), questionSetHash: undefined } as CheckpointMeta;
    expect(resumeIncompatibilities(loaded({ meta: v1 }))).toEqual(['legacy_meta']);
  });

  it('no_stored_manifest: no manifest.json', () => {
    expect(resumeIncompatibilities(loaded({ manifest: null }))).toEqual(['no_stored_manifest']);
  });

  it('legacy_summary: a judge line without its input hash, or a summary of the old shape', () => {
    expect(
      resumeIncompatibilities(
        loaded({ judged: new Map([['q1#0', judgeLine({ inputHash: undefined })]]) })
      )
    ).toEqual(['legacy_summary']);
    const { uncitedContentClaims: _a, unclassifiedUncited: _b, ...old } = summary();
    expect(
      resumeIncompatibilities(
        loaded({ judged: new Map([['q1#0', judgeLine({ summary: old as never })]]) })
      )
    ).toEqual(['legacy_summary']);
    // One bad line among good ones is enough, and is reported once.
    const mixed = new Map([
      ['q1#0', judgeLine()],
      ['q1#1', judgeLine({ key: 'q1#1', inputHash: undefined })],
      ['q1#2', judgeLine({ key: 'q1#2', inputHash: undefined })],
    ]);
    expect(resumeIncompatibilities(loaded({ judged: mixed }))).toEqual(['legacy_summary']);
  });

  it('legacy_evidence: a search without its call-start order (seq)', () => {
    const old = new Map([['q1', [stub({ searches: [{ seq: 1 }, {}] })]]]);
    expect(resumeIncompatibilities(loaded({ questions: old }))).toEqual(['legacy_evidence']);
    const text = new Map([['q1', [stub({ searches: [{ seq: '1' }] })]]]);
    expect(resumeIncompatibilities(loaded({ questions: text }))).toEqual(['legacy_evidence']);
  });

  it('lists every reason, in a fixed order', () => {
    const everything = loaded({
      meta: { ...meta({ version: 1 }), questionSetHash: undefined } as CheckpointMeta,
      manifest: null,
      judged: new Map([['q1#0', judgeLine({ inputHash: undefined })]]),
      questions: new Map([['q1', [stub({ searches: [{}] })]]]),
    });
    expect(resumeIncompatibilities(everything)).toEqual([
      'legacy_meta',
      'no_stored_manifest',
      'legacy_summary',
      'legacy_evidence',
    ]);
  });

  it('incompatibleResumeMessage names the reasons and points at --rescore', () => {
    const message = incompatibleResumeMessage(['legacy_meta', 'legacy_summary']);
    expect(message).toContain('legacy_meta, legacy_summary');
    expect(message).toContain('--rescore');
    expect(message).not.toContain('--recovered-manifest');
  });

  it('incompatibleResumeMessage adds --recovered-manifest only when there is no stored manifest', () => {
    expect(incompatibleResumeMessage(['no_stored_manifest'])).toContain('--recovered-manifest');
    expect(incompatibleResumeMessage(['legacy_meta', 'no_stored_manifest'])).toContain(
      '--rescore --recovered-manifest'
    );
  });

  it('the check runs before any database-dependent work (static)', () => {
    const at = BENCH_SOURCE.indexOf('resumeIncompatibilities(loaded)');
    expect(at).toBeGreaterThan(-1);
    for (const later of [
      'loadManifest(db.admin',
      'foreignEligibleSources(db.admin, committed)',
      'cache(rescore)',
      'chunkVectorsYielding(',
      'openCheckpoint(',
    ]) {
      const index = BENCH_SOURCE.indexOf(later);
      expect(index, later).toBeGreaterThan(at);
    }
    expect(BENCH_SOURCE).toMatch(
      /if \(loaded && !rescore\) \{\s*const reasons = resumeIncompatibilities\(loaded\);\s*if \(reasons\.length > 0\) throw new Error\(incompatibleResumeMessage\(reasons\)\)/
    );
  });

  it('a --rescore needs a stored manifest or --recovered-manifest, and not both (static)', () => {
    expect(BENCH_SOURCE).toMatch(
      /--recovered-manifest refused: this checkpoint stores its manifest/
    );
    expect(BENCH_SOURCE).toMatch(/incompatibleResumeMessage\(\['no_stored_manifest'\]\)/);
  });
});

describe('B5: the checkpoint stores and verifies its manifest', () => {
  it('openCheckpoint writes manifest.json, and loadCheckpoint returns it', () => {
    const base = fresh();
    const cp = openCheckpoint(base, meta(), false, undefined, manifest());
    const stored = JSON.parse(readFileSync(path.join(cp.dir, 'manifest.json'), 'utf8'));
    expect(stored).toEqual(manifest());
    expect(loadCheckpoint(base, TS).manifest).toEqual(manifest());
  });

  it('the stored manifest holds ids, versions and revisions only', () => {
    const base = fresh();
    const cp = openCheckpoint(base, meta(), false, undefined, manifest());
    const stored = JSON.parse(readFileSync(path.join(cp.dir, 'manifest.json'), 'utf8'));
    expect(Object.keys(stored).sort()).toEqual(['documents', 'lockHash', 'notes']);
    expect(Object.keys(stored.notes['ops-huddle:2026-05-11']).sort()).toEqual([
      'driveFileId',
      'id',
      'revision',
      'version',
    ]);
  });

  it('a checkpoint opened without a manifest stores none: loaded.manifest is null', () => {
    const base = fresh();
    const cp = openCheckpoint(base, meta());
    expect(existsSync(path.join(cp.dir, 'manifest.json'))).toBe(false);
    expect(loadCheckpoint(base, TS).manifest).toBeNull();
  });

  it('openCheckpoint refuses a manifest that does not match the meta manifest hash, writing nothing', () => {
    const base = fresh();
    const other = manifest({
      documents: { 'doc:handbook': { id: '44444444-4444-4444-8444-444444444444' } },
    });
    expect(refusal(() => openCheckpoint(base, meta(), false, undefined, other))).toBe(
      'checkpoint manifest does not match the meta manifest hash'
    );
    const cp = checkpointDir(base, TS);
    expect(existsSync(path.join(cp, 'meta.json'))).toBe(false);
    expect(existsSync(path.join(cp, 'manifest.json'))).toBe(false);
  });

  it('loadCheckpoint refuses a manifest whose hash is not the meta hash', () => {
    const base = fresh();
    const cp = openCheckpoint(base, meta(), false, undefined, manifest());
    const tampered = manifest();
    const note = tampered.notes['ops-huddle:2026-05-11'];
    if (note) note.id = '99999999-9999-4999-8999-999999999999';
    writeFileSync(path.join(cp.dir, 'manifest.json'), JSON.stringify(tampered));
    expect(refusal(() => loadCheckpoint(base, TS))).toBe(
      'input refused: checkpoint manifest.json does not match its meta'
    );
  });

  it('loadCheckpoint refuses a manifest of another lock', () => {
    const base = fresh();
    // The manifest hash does not cover the lock hash: only the explicit check can catch this.
    const cp = openCheckpoint(base, meta({ lockHash: OTHER64 }), false, undefined, manifest());
    expect(existsSync(path.join(cp.dir, 'manifest.json'))).toBe(true);
    expect(refusal(() => loadCheckpoint(base, TS))).toBe(
      'input refused: checkpoint manifest.json does not match its meta'
    );
  });

  it('a malformed manifest.json is a fixed refusal with no content', () => {
    const base = fresh();
    const cp = openCheckpoint(base, meta(), false, undefined, manifest());
    writeFileSync(path.join(cp.dir, 'manifest.json'), '{garbage_content_marker_plain_words');
    const message = refusal(() => loadCheckpoint(base, TS));
    expect(message).toBe('input refused: checkpoint manifest.json is not valid JSON');
    expect(message).not.toContain('garbage_content_marker');
    writeFileSync(
      path.join(cp.dir, 'manifest.json'),
      JSON.stringify({ ...manifest(), extra: 'x' })
    );
    expect(refusal(() => loadCheckpoint(base, TS))).toBe(
      'input refused: checkpoint manifest.json fails its schema'
    );
  });

  it('bench.eval.ts stores the manifest in every new checkpoint (static)', () => {
    expect(BENCH_SOURCE).toMatch(/textPolicy,\s*manifest\s*\)/);
  });
});

describe('B6: confined, exclusive checkpoint files', () => {
  const makeDangling = (base: string, ctx: { skip: (note?: string) => void }): string | null => {
    mkdirSync(base, { recursive: true });
    const target = path.join(base, '..', `target-${path.basename(base)}`);
    mkdirSync(target, { recursive: true });
    const link = path.join(base, 'dangling');
    try {
      symlinkSync(target, link, 'junction');
    } catch {
      rmSync(target, { recursive: true, force: true });
      ctx.skip('links cannot be created here');
      return null;
    }
    // The target goes away: the link now dangles.
    rmSync(target, { recursive: true, force: true });
    return link;
  };

  it('confinePath refuses a dangling link at the leaf', (ctx) => {
    const base = path.join(fresh(), 'out');
    const link = makeDangling(base, ctx);
    if (!link) return;
    expect(refusal(() => confinePath(base, link))).toMatch(/path refused/);
  });

  it('confinePath refuses a dangling link anywhere in the path above the leaf', (ctx) => {
    const base = path.join(fresh(), 'out');
    const link = makeDangling(base, ctx);
    if (!link) return;
    expect(refusal(() => confinePath(base, path.join(link, 'x', 'y.json')))).toMatch(
      /path refused/
    );
  });

  it('confinePath still allows a plain missing path inside the base', () => {
    const base = path.join(fresh(), 'out');
    expect(() => confinePath(base, path.join(base, 'new', 'file.json'))).not.toThrow();
  });

  it.each(['meta.json', 'questions.jsonl', 'judge.jsonl'])(
    'a new checkpoint refuses when %s already exists, and leaves it untouched',
    (name) => {
      const base = fresh();
      const cp = checkpointDir(base, TS);
      mkdirSync(cp, { recursive: true });
      writeFileSync(path.join(cp, name), 'EXISTING');
      expect(() => openCheckpoint(base, meta())).toThrow();
      expect(readFileSync(path.join(cp, name), 'utf8')).toBe('EXISTING');
    }
  );

  it('a new checkpoint with a manifest refuses when manifest.json already exists', () => {
    const base = fresh();
    const cp = checkpointDir(base, TS);
    mkdirSync(cp, { recursive: true });
    writeFileSync(path.join(cp, 'manifest.json'), 'EXISTING');
    expect(() => openCheckpoint(base, meta(), false, undefined, manifest())).toThrow();
    expect(readFileSync(path.join(cp, 'manifest.json'), 'utf8')).toBe('EXISTING');
  });

  it('a second new checkpoint at the same timestamp refuses (exclusive creation)', () => {
    const base = fresh();
    openCheckpoint(base, meta());
    expect(() => openCheckpoint(base, meta())).toThrow();
  });

  it('a new checkpoint creates its question and judge files empty at open', () => {
    const base = fresh();
    const cp = openCheckpoint(base, meta());
    expect(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(path.join(cp.dir, 'judge.jsonl'), 'utf8')).toBe('');
  });

  it('a RESUME opens existing files for appending and does not refuse them', () => {
    const base = fresh();
    openCheckpoint(base, meta());
    expect(() => openCheckpoint(base, meta(), true)).not.toThrow();
  });
});

describe('S1: rescoring is bound to the input judged', () => {
  const where = { questionId: 'q1', stepIndex: 0, type: 'lookup' };
  const changed: JudgeInput = { ...input, answer: 'A different answer [1].' };
  const entry = () => judgeDebugEntry(where, input, [verdict], null);
  const line = (over: Partial<JudgeLine> = {}): JudgeLine => ({
    key: 'q1#0',
    answerHash: HASH16,
    inputHash: judgeInputHash(input),
    summary: summary({ error: 'judge_error:provider' }),
    debug: entry(),
    ...over,
  });

  it('re-derives when the stored input hashes to the line hash and to the current input', () => {
    const again = rescoreJudgement(line(), where, 1, input);
    expect(again?.summary.error).toBeNull();
    expect(again?.summary.faithfulness).toBe(1);
  });

  it('null when the stored debug input does not hash to the line inputHash', () => {
    const tampered = entry();
    tampered.input = changed;
    expect(rescoreJudgement(line({ debug: tampered }), where, 1, input)).toBeNull();
    // Even when it happens to equal the CURRENT input: the line says it judged something else.
    expect(rescoreJudgement(line({ debug: tampered }), where, 1, changed)).toBeNull();
  });

  it('null when the stored input is not the current step input', () => {
    expect(rescoreJudgement(line(), where, 1, changed)).toBeNull();
    expect(
      rescoreJudgement(line(), where, 1, { ...input, sources: [{ n: 1, title: 'x', text: 'y' }] })
    ).toBeNull();
  });

  it('a legacy line with no inputHash is accepted only when debug.input equals the current input', () => {
    const legacy = line({ inputHash: undefined });
    expect(rescoreJudgement(legacy, where, 1, input)).not.toBeNull();
    expect(rescoreJudgement(legacy, where, 1, changed)).toBeNull();
  });

  it('still null with no debug record or the wrong number of runs', () => {
    expect(rescoreJudgement(line({ debug: null }), where, 1, input)).toBeNull();
    expect(rescoreJudgement(line(), where, 2, input)).toBeNull();
  });

  it('the rescore path makes no OPENAI_API_KEY check and its cache is offline (static)', () => {
    expect(BENCH_SOURCE).toMatch(/mode === 'full' && !rescore && !process\.env\.OPENAI_API_KEY/);
    expect(BENCH_SOURCE).toMatch(/const embeddings = cache\(rescore\)/);
    expect(BENCH_SOURCE).toMatch(/offline: offline \|\| forceOffline/);
    // Passes the CURRENT step input to the rescore.
    expect(BENCH_SOURCE).toMatch(/rescoreJudgement\(\s*line,[\s\S]*?judgeRuns,\s*input\s*\)/);
  });
});

describe('S5: repairTornTail', () => {
  const file = () => path.join(fresh(), 'lines.jsonl');
  const run = (content: string): string => {
    const target = file();
    writeFileSync(target, content);
    repairTornTail(target);
    return readFileSync(target, 'utf8');
  };

  it('keeps a final line that is complete JSON without a newline, and adds the newline', () => {
    expect(run('{"a":1}\n{"b":2}')).toBe('{"a":1}\n{"b":2}\n');
    expect(run('{"only":true}')).toBe('{"only":true}\n');
  });

  it('cuts a torn final line, keeping the complete lines before it', () => {
    expect(run('{"a":1}\n{"b":')).toBe('{"a":1}\n');
    expect(run('{"a":1}\n{"b":2}\n{"c"')).toBe('{"a":1}\n{"b":2}\n');
  });

  it('a lone torn line is cut to an empty file', () => {
    expect(run('{"a":')).toBe('');
  });

  it('cuts a torn line after multi-byte text at the right byte offset', () => {
    expect(run('{"a":"é"}\n{"b":"é')).toBe('{"a":"é"}\n');
  });

  it('leaves an empty file, a newline-terminated file and a missing file alone', () => {
    expect(run('')).toBe('');
    expect(run('{"a":1}\n')).toBe('{"a":1}\n');
    expect(() => repairTornTail(path.join(fresh(), 'missing.jsonl'))).not.toThrow();
  });

  it('a kept final record loads after the repair (no lost work)', () => {
    const base = fresh();
    const cp = openCheckpoint(base, meta());
    cp.appendQuestion('q1', [stub()]);
    const questions = path.join(cp.dir, 'questions.jsonl');
    // Simulate a kill after the record but before its newline.
    writeFileSync(questions, readFileSync(questions, 'utf8').trimEnd());
    openCheckpoint(base, meta(), true);
    expect(readFileSync(questions, 'utf8').endsWith('\n')).toBe(true);
    // The record itself survives (one intact line), it was not cut.
    expect(readFileSync(questions, 'utf8').trim().split('\n')).toHaveLength(1);
  });
});

describe('S6: the text decision is captured at open and re-checked on every text append', () => {
  it('meta is frozen: changing it afterwards, or the caller object, changes nothing', () => {
    const base = fresh();
    const given = meta({ debugText: true });
    const cp = openCheckpoint(base, given, false, allowedPolicy());
    expect(Object.isFrozen(cp.meta)).toBe(true);
    expect(() => {
      (cp.meta as { debugText: boolean }).debugText = false;
    }).toThrow(TypeError);
    // The caller's own object is a separate copy.
    given.debugText = false;
    given.questionIds.push('q2');
    expect(cp.meta.debugText).toBe(true);
    expect(cp.meta.questionIds).toEqual(['q1']);
  });

  it('a text-free checkpoint stays text-free when its meta is changed to debugText afterwards', () => {
    const base = fresh();
    const given = meta({ debugText: false });
    const cp = openCheckpoint(base, given);
    given.debugText = true;
    expect(() => {
      (cp.meta as { debugText: boolean }).debugText = true;
    }).toThrow(TypeError);
    cp.appendQuestion('q1', [stub()]);
    const line = JSON.parse(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8').trim());
    expect(line.steps).toBeNull();
    // The meta on disk says what was decided at open.
    expect(JSON.parse(readFileSync(path.join(cp.dir, 'meta.json'), 'utf8')).debugText).toBe(false);
  });

  it('a text append after the policy is revoked is refused, and nothing is written', () => {
    const base = fresh();
    const policy = allowedPolicy();
    const cp = openCheckpoint(base, meta({ debugText: true }), false, policy);
    confirmTextPolicy(policy, 2);
    expect(() => cp.appendQuestion('q1', [stub()])).toThrow(DebugTextRefused);
    expect(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8')).toBe('');
    const debug = judgeDebugEntry(
      { questionId: 'q1', stepIndex: 0, type: 'lookup' },
      input,
      [verdict],
      null
    );
    expect(() =>
      cp.appendJudge({
        key: 'q1#0',
        answerHash: HASH16,
        inputHash: HASH16,
        summary: summary(),
        debug,
      })
    ).toThrow(DebugTextRefused);
    expect(readFileSync(path.join(cp.dir, 'judge.jsonl'), 'utf8')).toBe('');
  });

  it('a judge line with no debug record is still allowed after revocation (it holds no text)', () => {
    const base = fresh();
    const policy = allowedPolicy();
    const cp = openCheckpoint(base, meta({ debugText: true }), false, policy);
    confirmTextPolicy(policy, 1);
    expect(() =>
      cp.appendJudge({
        key: 'q1#0',
        answerHash: HASH16,
        inputHash: HASH16,
        summary: summary(),
        debug: null,
      })
    ).not.toThrow();
  });

  it('text appends before revocation work', () => {
    const base = fresh();
    const cp = openCheckpoint(base, meta({ debugText: true }), false, allowedPolicy(), manifest());
    expect(() => cp.appendQuestion('q1', [stub()])).not.toThrow();
    expect(readFileSync(path.join(cp.dir, 'questions.jsonl'), 'utf8')).toContain(
      '"questionId":"q1"'
    );
  });
});
