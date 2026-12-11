import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AI_MODELS } from '@hr-portal/ai';
import { describe, expect, it, vi } from 'vitest';
import {
  SUMMARY_MODEL,
  generateSummary,
  transcribeAudio,
} from '../../supabase/functions/transcribe-recording/providers';

/**
 * Guards the AI model lifecycle (see "Models" in docs/apps/web/api/ai.md):
 *  - model ids live in packages/ai/src/models.ts and nowhere else, except the few local constants that
 *    cannot import it (scripts, Supabase Edge Functions, n8n workflow JSON), which must equal AI_MODELS;
 *  - no retired or policy-excluded id may appear in scanned source.
 *
 * Scope. Scanned: files git tracks (plus new, not-yet-ignored ones) under apps/, packages/, scripts/,
 * supabase/functions/, n8n/ and .github/workflows/, with a code, script or config extension (.ts
 * .tsx .mts .cts .js .jsx .mjs .cjs .json .yml .yaml .toml .sh).
 * Not scanned: supabase/migrations/ (append-only history), docs/ and every .md file (prose and
 * history), node_modules/, build output (.next*, dist/, build/, coverage/, .turbo/), tests/ (which
 * hold fixtures such as this file), and ignored files. A path matching none of the scanned
 * extensions is not checked, so add the extension here when introducing a new executable type.
 *
 * Out of scope: ids built at runtime (string concatenation, template pieces) and values supplied by
 * the environment (`OPENAI_MODEL`, `EMBEDDING_MODEL`, deployment settings). The guard reads source
 * text only, so check those settings when rotating a model.
 *
 * Detection is built from the retired and policy lists themselves, so every id on a list is found
 * (quoted, bare in comments or shell, and as a plain `model: o3-mini` YAML/env value), with dated
 * variants. Ids not on any list are found by family patterns and reported as stray.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['apps', 'packages', 'scripts', 'supabase/functions', 'n8n', '.github/workflows'];
const EXCLUDED_SEGMENTS = [
  'supabase/migrations/',
  'docs/',
  'node_modules/',
  '.next',
  '/dist/',
  '/build/',
  '/coverage/',
  '.turbo/',
];
const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.yml',
  '.yaml',
  '.toml',
  '.sh',
]);
const MODELS_FILE = 'packages/ai/src/models.ts';

const DEPRECATIONS_URL = 'https://platform.openai.com/docs/deprecations';

/**
 * Model ids OpenAI has retired or scheduled for shutdown, from the deprecations page as fetched on
 * 2026-12-11 (https://developers.openai.com/api/docs/deprecations; the page shows no "last updated"
 * date, and the older rows were read from a partly summarised copy, so extend this list when a new
 * announcement appears rather than treating it as exhaustive). Each entry also covers its dated
 * snapshots (`<id>-YYYY-MM-DD`). Shutdown dates are in the comments.
 *
 * `gpt-4o` and `gpt-4o-mini` are listed on the page by snapshot (`gpt-4o-2024-08-06`, `gpt-4o-2024-11-20`,
 * `gpt-4o-mini-2024-07-18`, shutdown 2027-01-14); the aliases are retired with them.
 */
const RETIRED_IDS = [
  // Shutdown 2026-12-11
  'gpt-5',
  'gpt-5-mini',
  'gpt-5-nano',
  'gpt-5-pro',
  'o3',
  'o3-pro',
  // 2027-01-06
  'tts-1',
  'tts-1-hd',
  'gpt-4o-mini-tts',
  // 2027-01-14
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
  // 2027-01-20
  'gpt-realtime',
  'gpt-realtime-mini',
  'gpt-audio',
  'gpt-audio-mini',
  'gpt-4o-audio',
  'gpt-4o-realtime',
  'gpt-4o-mini-audio',
  'gpt-4o-mini-realtime',
  // 2027-02-01
  'gpt-5.5-cyber-preview',
  // 2027-02-26
  'whisper-1',
  'gpt-4o-transcribe',
  'gpt-4o-mini-transcribe',
  'gpt-4o-transcribe-diarize',
  // 2027-04-01
  'gpt-5.1',
  'gpt-5.3-codex',
  'gpt-5.4-nano',
  // 2027-06-01
  'gpt-realtime-2',
  'gpt-live-1',
  // Already shut down (2025-2026)
  'gpt-3.5-turbo',
  'gpt-3.5-turbo-instruct',
  'gpt-4',
  'gpt-4-turbo',
  'gpt-4-turbo-preview',
  'gpt-4-32k',
  'gpt-4-vision-preview',
  'gpt-4.1-nano',
  'gpt-4.5-preview',
  'gpt-4o-audio-preview',
  'gpt-4o-mini-audio-preview',
  'gpt-4o-realtime-preview',
  'gpt-4o-mini-realtime-preview',
  'gpt-4o-search-preview',
  'gpt-4o-mini-search-preview',
  'chatgpt-4o-latest',
  'gpt-5-chat-latest',
  'gpt-5-codex',
  'gpt-5.1-chat-latest',
  'gpt-5.1-codex',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini',
  'gpt-5.2-chat-latest',
  'gpt-5.2-codex',
  'gpt-5.3-chat-latest',
  'gpt-5.4-cyber',
  'o1',
  'o1-mini',
  'o1-preview',
  'o1-pro',
  'o3-mini',
  'o3-deep-research',
  'o4-mini',
  'o4-mini-deep-research',
  'codex-mini-latest',
  'computer-use-preview',
  'text-moderation-007',
  'text-moderation-stable',
  'text-moderation-latest',
];

/**
 * Anthropic ids retired per the owner's list of 2026-12-11 (not read from Anthropic's deprecations
 * page, so verify there when rotating). Each also covers its dated snapshots (`<id>-YYYYMMDD`), so
 * the bare ids stand for e.g. `claude-3-5-haiku-20241022` and `claude-sonnet-4-5-20250929`.
 * Claude ids are only checked against these lists; they are not part of `AI_MODELS`.
 */
const RETIRED_ANTHROPIC_IDS = [
  'claude-3-5-haiku',
  'claude-3-5-haiku-latest',
  'claude-3-haiku',
  'claude-sonnet-4-5',
  'claude-opus-4-1',
  'claude-opus-4',
  'claude-sonnet-4',
];

/**
 * Not retired, but excluded by owner policy. A prefix matches itself and everything after it
 * (`gpt-5.4` covers `gpt-5.4-pro`), except ids listed in the retired lists, which are reported as
 * retired instead.
 *  - `gpt-5.4*`, `gpt-5.2*`: OpenAI's announced cutoff (2027-01-11) is narrow: it stops serving these
 *    with EU data residency and `service_tier: fast` or `priority`. The repo's exclusion is broader on
 *    purpose: it keeps these families out of the code entirely, whatever the tier or region.
 *  - `claude-haiku-4-5*`: previous generation; Claude Haiku 5.5 (`claude-haiku-5-5`) replaces it.
 */
const POLICY_EXCLUDED = [
  { prefix: 'gpt-5.4', reason: 'repo policy; OpenAI ends EU fast/priority serving 2027-01-11' },
  { prefix: 'gpt-5.2', reason: 'repo policy; OpenAI ends EU fast/priority serving 2027-01-11' },
  { prefix: 'claude-haiku-4-5', reason: 'previous generation; use claude-haiku-5-5' },
];

type Retirement = { kind: 'retired' | 'policy-excluded'; id: string; reason: string };

function retirementFor(id: string): Retirement | undefined {
  // `<base>-YYYY-MM-DD` (OpenAI) and `<base>-YYYYMMDD` (Anthropic) are dated snapshots of `<base>`.
  const dated = (base: string) =>
    id === base || new RegExp(`^${escapeRegExp(base)}-(?:\\d{4}-\\d{2}-\\d{2}|\\d{8})$`).test(id);
  const retired = [...RETIRED_IDS, ...RETIRED_ANTHROPIC_IDS].find(dated);
  if (retired) return { kind: 'retired', id: retired, reason: 'retired' };
  const policy = POLICY_EXCLUDED.find(({ prefix }) => id === prefix || id.startsWith(`${prefix}-`));
  return policy ? { kind: 'policy-excluded', id: policy.prefix, reason: policy.reason } : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Optional dated-snapshot suffix: `-YYYY-MM-DD` (OpenAI) or `-YYYYMMDD` (Anthropic). */
const DATED_SUFFIX = String.raw`(?:-\d{4}-\d{2}-\d{2}|-\d{8})?`;
const isOSeries = (id: string): boolean => /^o\d/.test(id);

/** Regex source matching every listed non-o-series id with an optional dated suffix, longest first. */
const LISTED_IDS = [...RETIRED_IDS, ...RETIRED_ANTHROPIC_IDS]
  .filter((id) => !isOSeries(id))
  .sort((a, b) => b.length - a.length)
  .map((id) => `${escapeRegExp(id)}${DATED_SUFFIX}`)
  .join('|');
/** Policy-excluded prefixes match themselves and anything after them (`gpt-5.4-pro`). */
const POLICY_IDS = POLICY_EXCLUDED.map(({ prefix }) => `${escapeRegExp(prefix)}[\\w.-]*`).join('|');
/** Family patterns for ids that are on no list; they are reported as stray unless allow-listed. */
const FAMILY_IDS = [
  String.raw`gpt-(?:\d|transcribe|live|realtime|audio|image|oss)[\w.-]*`,
  String.raw`text-embedding-(?:\d|ada)[\w.-]*`,
  String.raw`whisper-\d[\w.-]*`,
  String.raw`tts-\d[\w.-]*`,
  String.raw`claude-(?:\d|haiku|sonnet|opus)[\w.-]*`,
].join('|');
// A listed id must end the token; a trailing dot is allowed as sentence punctuation.
const TOKEN_END = String.raw`(?![\w-]|\.\w)`;

/**
 * Model ids. Non-o-series ids are found as tokens (not preceded by a word character, dot or dash, so
 * `chatgpt-style` and `data-gpt-4o` are not ids): listed ids, policy prefixes, then family patterns
 * that need a version digit or known family after the prefix, which keeps look-alikes such as
 * `data-testid="gpt-status"` or `whisper-mode` out. o-series ids (`o3`, `o3-mini`) are also common
 * words and variable names, so they count only when quoted (`"o3-mini"`) or as the plain value of a
 * `model` key (`model: o3-mini`, `OPENAI_MODEL=o3-mini`).
 */
const MODEL_ID_PATTERN = new RegExp(
  [
    String.raw`(?<![\w.-])(?:(?:${LISTED_IDS})${TOKEN_END}|${POLICY_IDS}|${FAMILY_IDS})`,
    String.raw`(?<=["'\x60\\])o\d+(?:-[\w.]+)*(?=["'\x60\\])`,
    String.raw`(?<=[Mm][Oo][Dd][Ee][Ll]\w*["']?\s*[:=]\s*)o\d+(?:-[\w.]+)*${TOKEN_END}`,
  ].join('|'),
  'g'
);

interface IdMatch {
  id: string;
  start: number;
  end: number;
}

function findModelIds(text: string): Array<IdMatch> {
  return [...text.matchAll(MODEL_ID_PATTERN)].map((match) => {
    // A trailing dot or dash is sentence punctuation, not part of the id.
    const id = match[0].replace(/[.-]+$/, '');
    const start = match.index ?? 0;
    return { id, start, end: start + id.length };
  });
}

/** Local copies of a model id in code that cannot import `AI_MODELS`. Each must equal it. */
interface AllowedConstant {
  file: string;
  /** Matches the constant's declaration; capture group 1 is the id. */
  pattern: RegExp;
  expected: keyof typeof AI_MODELS;
}

const N8N_LUNA = /\\"model\\": \\"(gpt-[^\\"]+)\\"/g;
const ALLOWED_CONSTANTS: Array<AllowedConstant> = [
  {
    file: 'scripts/backfill/backfill-invoice-php-amounts.mjs',
    pattern: /const FAST_MODEL = '([^']+)'/g,
    expected: 'fast',
  },
  {
    file: 'scripts/backfill/backfill-invoice-php-amounts.mjs',
    pattern: /const STRONG_MODEL = '([^']+)'/g,
    expected: 'strong',
  },
  {
    file: 'scripts/drive/ingest-drive-doc.mjs',
    pattern: /const EMBEDDING_MODEL = '([^']+)'/g,
    expected: 'embedding',
  },
  {
    file: 'supabase/functions/generate-embeddings/index.ts',
    pattern: /const DEFAULT_EMBEDDING_MODEL = '([^']+)'/g,
    expected: 'embedding',
  },
  {
    file: 'supabase/functions/transcribe-recording/providers.ts',
    pattern: /const TRANSCRIPTION_MODEL = '([^']+)'/g,
    expected: 'transcription',
  },
  ...[
    'n8n/workflows/intern-eod-telegram-department-digest.json',
    'n8n/workflows/intern-weekly-projects-digest-prod.json',
    'n8n/workflows/intern-weekly-projects-digest.json',
  ].map((file) => ({ file, pattern: N8N_LUNA, expected: 'fast' as const })),
];

/** Whether the guard reads this repo-relative path. */
function isScanned(file: string): boolean {
  const normalized = file.replace(/\\/g, '/');
  return (
    SCANNED_EXTENSIONS.has(path.extname(normalized)) &&
    !EXCLUDED_SEGMENTS.some((segment) =>
      `/${normalized}`.includes(segment.startsWith('/') ? segment : `/${segment}`)
    ) &&
    !normalized.endsWith('tests/lib/ai-model-ids.test.ts')
  );
}

/** Tracked files plus new, not-yet-committed ones (never ignored files), so the guard works before the first commit. */
function trackedSourceFiles(): Array<string> {
  const output = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SCAN_DIRS],
    {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }
  );
  return output.split('\0').filter((file) => file && isScanned(file));
}

function read(file: string): string {
  // latin1 never throws on stray bytes (some n8n exports are not valid UTF-8); ids are ASCII.
  return readFileSync(path.join(ROOT, file), 'latin1');
}

const files = trackedSourceFiles();
const contents = new Map(files.map((file) => [file, read(file)]));

describe('model id detection', () => {
  it('finds ids in code, comments and escaped JSON, and ignores look-alikes', () => {
    const text = [
      "const a = 'gpt-4o-mini';",
      '// uses text-embedding-3-small, then whisper-1.',
      String.raw`\"model\": \"gpt-6-luna\"`,
      'const m = "o3-mini";',
      'const o1 = chatgpt-style; const x = o3 + 1;',
    ].join('\n');
    expect(findModelIds(text).map((match) => match.id)).toEqual([
      'gpt-4o-mini',
      'text-embedding-3-small',
      'whisper-1',
      'gpt-6-luna',
      'o3-mini',
    ]);
  });

  it('does not match non-model look-alikes', () => {
    const text = [
      '<div data-testid="gpt-status">',
      "const mode = 'whisper-mode'; // chatgpt-style output",
      "import x from './text-embedding-component';",
      "const id = 'gpt-4o-status-pill'.length; const t = 'tts-player';",
      'const ratio = o3 + o1;',
    ].join('\n');
    expect(findModelIds(text).map((match) => match.id)).toEqual(['gpt-4o-status-pill']);
  });

  it('classifies retired ids and their dated snapshots as retired', () => {
    expect(retirementFor('gpt-4o')).toMatchObject({ kind: 'retired', id: 'gpt-4o' });
    expect(retirementFor('gpt-4o-2024-08-06')).toMatchObject({ kind: 'retired', id: 'gpt-4o' });
    expect(retirementFor('gpt-4o-mini-2024-07-18')).toMatchObject({
      kind: 'retired',
      id: 'gpt-4o-mini',
    });
    expect(retirementFor('gpt-4o-mini-tts-2025-12-15')).toMatchObject({
      kind: 'retired',
      id: 'gpt-4o-mini-tts',
    });
    expect(retirementFor('whisper-1')).toMatchObject({ kind: 'retired', id: 'whisper-1' });
    expect(retirementFor('o3')).toMatchObject({ kind: 'retired', id: 'o3' });
    expect(retirementFor('o3-2025-04-16')).toMatchObject({ kind: 'retired', id: 'o3' });
    expect(retirementFor('o1-pro')).toMatchObject({ kind: 'retired', id: 'o1-pro' });
    expect(retirementFor('gpt-5.4-nano-2026-03-17')).toMatchObject({
      kind: 'retired',
      id: 'gpt-5.4-nano',
    });
    expect(retirementFor('gpt-5.2-codex')).toMatchObject({ kind: 'retired', id: 'gpt-5.2-codex' });
  });

  it('reports the gpt-5.4 and gpt-5.2 families as policy-excluded, not retired', () => {
    for (const [id, prefix] of [
      ['gpt-5.4', 'gpt-5.4'],
      ['gpt-5.4-mini', 'gpt-5.4'],
      ['gpt-5.4-pro', 'gpt-5.4'],
      ['gpt-5.2', 'gpt-5.2'],
    ] as const) {
      expect(retirementFor(id), id).toMatchObject({ kind: 'policy-excluded', id: prefix });
    }
  });

  it('classifies retired Claude ids and their dated snapshots as retired', () => {
    for (const [id, base] of [
      ['claude-3-5-haiku-20241022', 'claude-3-5-haiku'],
      ['claude-3-haiku-20240307', 'claude-3-haiku'],
      ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5'],
      ['claude-opus-4-1-20250805', 'claude-opus-4-1'],
      ['claude-opus-4-20250514', 'claude-opus-4'],
      ['claude-sonnet-4-20250514', 'claude-sonnet-4'],
      ['claude-sonnet-4', 'claude-sonnet-4'],
    ] as const) {
      expect(retirementFor(id), id).toMatchObject({ kind: 'retired', id: base });
    }
  });

  it('reports Claude Haiku 4.5 as policy-excluded (previous generation), not retired', () => {
    for (const id of ['claude-haiku-4-5', 'claude-haiku-4-5-20251001']) {
      expect(retirementFor(id), id).toMatchObject({
        kind: 'policy-excluded',
        id: 'claude-haiku-4-5',
        reason: expect.stringContaining('previous generation'),
      });
    }
  });

  it('does not flag current Claude ids, other Claude families, or look-alikes', () => {
    for (const id of [
      'claude-haiku-5-5',
      'claude-opus-4-5',
      'claude-sonnet-5-5',
      'claude-opus-5-5',
    ]) {
      expect(retirementFor(id), id).toBeUndefined();
    }
    expect(
      findModelIds("import 'claude-code'; const m = 'claude-haiku-5-5';").map((m) => m.id)
    ).toEqual(['claude-haiku-5-5']);
  });

  it('does not flag current models or ids that merely share a retired prefix', () => {
    for (const id of [
      'gpt-6-luna',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-transcribe',
      'gpt-live-transcribe',
      'text-embedding-3-small',
      'gpt-4o-future-variant',
      'o30',
    ]) {
      expect(retirementFor(id), id).toBeUndefined();
    }
  });

  it('finds ids in executable and config extensions beyond .ts', () => {
    const line = "const model = 'gpt-4o-mini';";
    expect(findModelIds(line).map((match) => match.id)).toEqual(['gpt-4o-mini']);
    for (const file of [
      'scripts/tools/run.mts',
      'packages/ai/src/x.cts',
      'scripts/job.cjs',
      'apps/web/config.yaml',
      '.github/workflows/ci.yml',
      'n8n/workflows/flow.json',
    ]) {
      expect(isScanned(file), file).toBe(true);
    }
  });

  it('finds every retired id on its own list, in each way it can be written, and classifies it', () => {
    const dated = (id: string) =>
      id.startsWith('claude-') ? `${id}-20250101` : `${id}-2025-01-01`;
    for (const id of [...RETIRED_IDS, ...RETIRED_ANTHROPIC_IDS]) {
      const contexts = [
        `const m = "${id}";`,
        `const m = '${id}';`,
        String.raw`\"model\": \"${id}\"`,
        `model: ${id}`,
        `OPENAI_MODEL=${id}`,
        ...(isOSeries(id) ? [] : [`# switched to ${id}.`, `curl -d model=${id} --data x`]),
      ];
      for (const context of contexts) {
        const found = findModelIds(context).map((match) => match.id);
        expect(found, `${id} in: ${context}`).toEqual([id]);
        expect(retirementFor(id), id).toMatchObject({ kind: 'retired', id });
      }
      if (/latest|stable/.test(id)) continue;
      const snapshot = dated(id);
      expect(
        findModelIds(`const m = '${snapshot}';`).map((m) => m.id),
        snapshot
      ).toEqual([snapshot]);
      expect(retirementFor(snapshot), snapshot).toMatchObject({ kind: 'retired', id });
    }
  });

  it('finds every policy-excluded prefix, its variants and dated snapshots, and classifies them', () => {
    for (const { prefix } of POLICY_EXCLUDED) {
      const dated = prefix.startsWith('claude-') ? `${prefix}-20251001` : `${prefix}-2026-03-17`;
      for (const id of [prefix, `${prefix}-pro`, dated]) {
        for (const context of [`const m = '${id}';`, `model: ${id}`, `# see ${id}.`]) {
          expect(
            findModelIds(context).map((match) => match.id),
            context
          ).toEqual([id]);
        }
        expect(retirementFor(id), id).toMatchObject({ kind: 'policy-excluded', id: prefix });
      }
    }
  });

  it('finds plain YAML and env values, including o-series ids, but not o-series look-alikes', () => {
    const yaml = [
      'steps:',
      '  - name: Eval',
      '    env:',
      '      model: o3-mini',
      '      OPENAI_MODEL: gpt-4o',
    ];
    expect(findModelIds(yaml.join('\n')).map((match) => match.id)).toEqual(['o3-mini', 'gpt-4o']);
    expect(findModelIds('model = "o4-mini"').map((match) => match.id)).toEqual(['o4-mini']);
    expect(findModelIds('# o3 is the third output; model: o3').map((match) => match.id)).toEqual([
      'o3',
    ]);
    expect(findModelIds('name: o3-mini-runner-label').map((match) => match.id)).toEqual([]);
    expect(findModelIds('const x = o3 + o1; // o1 pass').map((match) => match.id)).toEqual([]);
  });

  it('scans YAML workflows and shell scripts that are tracked', () => {
    expect(files).toContain('.github/workflows/ci.yml');
    expect(files).toContain('scripts/deployment/vercel-setup.sh');
    expect(
      findModelIds('#!/usr/bin/env bash\nMODEL=whisper-1 ./run.sh').map((match) => match.id)
    ).toEqual(['whisper-1']);
  });

  it('skips documentation, migrations, build output and the guard itself', () => {
    for (const file of [
      'supabase/migrations/20261201000001_x.sql',
      'docs/apps/web/api/ai.md',
      'packages/ai/README.md',
      '.github/workflows/README.md',
      'apps/web/.next-build/server.js',
      'node_modules/openai/index.js',
      'tests/lib/ai-model-ids.test.ts',
    ]) {
      expect(isScanned(file), file).toBe(false);
    }
  });

  it('scans the source tree', () => {
    expect(files).toContain(MODELS_FILE);
    expect(files).toContain('supabase/functions/transcribe-recording/index.ts');
    expect(files).toContain('supabase/functions/transcribe-recording/summary.ts');
    expect(files.some((file) => file.startsWith('supabase/migrations/'))).toBe(false);
    expect(files.some((file) => file.endsWith('.md'))).toBe(false);
  });
});

/**
 * Ids in `text` that are neither inside an allow-listed constant for `file` nor Claude ids (those
 * are covered by the retired and policy-excluded checks, not by AI_MODELS).
 */
function strayIds(file: string, text: string): Array<string> {
  const allowedRanges = ALLOWED_CONSTANTS.filter((entry) => entry.file === file).flatMap((entry) =>
    [...text.matchAll(entry.pattern)].map((match) => {
      const start = (match.index ?? 0) + match[0].indexOf(match[1] ?? '');
      return { start, end: start + (match[1] ?? '').length };
    })
  );
  return findModelIds(text)
    .filter(({ id }) => !id.startsWith('claude-'))
    .filter(
      ({ start, end }) => !allowedRanges.some((range) => start >= range.start && end <= range.end)
    )
    .map(({ id }) => id);
}

function offendersOfKind(kind: Retirement['kind']): Array<string> {
  const offenders: Array<string> = [];
  for (const [file, text] of contents) {
    for (const { id } of findModelIds(text)) {
      const found = retirementFor(id);
      if (found?.kind === kind) offenders.push(`${file}: ${id} (${found.reason})`);
    }
  }
  return offenders;
}

describe('AI model ids', () => {
  it('does not use a retired or policy-excluded id for any AI_MODELS key', () => {
    for (const [key, id] of Object.entries(AI_MODELS)) {
      expect(
        retirementFor(id),
        `AI_MODELS.${key} = ${id} is retired or policy-excluded`
      ).toBeUndefined();
    }
  });

  it('has no retired model id anywhere in scanned source', () => {
    const offenders = offendersOfKind('retired');
    expect(
      offenders,
      `Retired OpenAI model ids found. Move to a current model in ${MODELS_FILE}; see ${DEPRECATIONS_URL}`
    ).toEqual([]);
  });

  it('has no policy-excluded model id anywhere in scanned source', () => {
    const offenders = offendersOfKind('policy-excluded');
    expect(
      offenders,
      `These ids are excluded by policy (reason in brackets): the gpt-5.4*/gpt-5.2* families and previous-generation Claude Haiku. Use AI_MODELS (${MODELS_FILE}) or claude-haiku-5-5. See ${DEPRECATIONS_URL}`
    ).toEqual([]);
  });

  it('sends the recording summary to the current Claude Haiku through the production wiring', async () => {
    // index.ts hands `generateSummary` to the pipeline, so the model is whatever the outbound request
    // carries. Inject `fetch` and read the request body instead of matching source text.
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }),
          {
            status: 200,
          }
        )
    ) as unknown as typeof fetch;
    await generateSummary('placeholder transcript', { env: () => 'placeholder', fetchImpl });

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'claude-haiku-5-5' });
    expect(SUMMARY_MODEL).toBe('claude-haiku-5-5');
  });

  it('sends the recording transcription to the configured transcription model', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ text: 'ok' }), { status: 200 })
    ) as unknown as typeof fetch;
    await transcribeAudio(new Uint8Array([1]), 'a.mp3', { env: () => 'placeholder', fetchImpl });

    const [, init] = vi.mocked(fetchImpl).mock.calls[0] as unknown as [string, RequestInit];
    expect((init.body as FormData).get('model')).toBe(AI_MODELS.transcription);
  });

  it('keeps index.ts on those providers and free of its own model ids', () => {
    const text = contents.get('supabase/functions/transcribe-recording/index.ts') ?? '';
    expect(text).toContain("from './providers.ts'");
    expect(text).toContain('summarize: generateSummary');
    expect(text).toContain('await transcribeAudio(audioBytes, filename)');
    // No model literal of its own that could drift from the pinned providers.
    expect(findModelIds(text).map((match) => match.id)).toEqual([]);
    expect(text).not.toMatch(/claude-|SUMMARY_MODEL|TRANSCRIPTION_MODEL/);
  });

  it('has model ids only in packages/ai/src/models.ts and the allow-listed constants', () => {
    const offenders = [...contents]
      .filter(([file]) => file !== MODELS_FILE)
      .flatMap(([file, text]) => strayIds(file, text).map((id) => `${file}: ${id}`));
    expect(
      offenders,
      `Read model ids from AI_MODELS (${MODELS_FILE}) instead of writing them inline. Scripts and Edge Functions keep a local constant listed in ALLOWED_CONSTANTS.`
    ).toEqual([]);
  });

  it.each(ALLOWED_CONSTANTS.map((entry) => [entry.file, entry] as const))(
    '%s keeps its local constant equal to AI_MODELS',
    (file, entry) => {
      const ids = [...(contents.get(file) ?? '').matchAll(entry.pattern)].map((match) => match[1]);
      expect(
        ids.length,
        `${file} no longer declares the constant this guard checks`
      ).toBeGreaterThan(0);
      for (const id of ids) {
        expect(id, `${file} must equal AI_MODELS.${entry.expected}`).toBe(
          AI_MODELS[entry.expected]
        );
      }
    }
  );

  it('defines every AI_MODELS id literally in models.ts', () => {
    const declared = findModelIds(contents.get(MODELS_FILE) ?? '').map((match) => match.id);
    for (const id of Object.values(AI_MODELS)) {
      expect(declared).toContain(id);
    }
  });
});
