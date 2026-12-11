import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AI_MODELS } from '@hr-portal/ai';
import { describe, expect, it } from 'vitest';

/**
 * Guards the AI model lifecycle (see "Models" in docs/apps/web/api/ai.md):
 *  - model ids live in packages/ai/src/models.ts and nowhere else, except the few local constants that
 *    cannot import it (scripts, Supabase Edge Functions, n8n workflow JSON), which must equal AI_MODELS;
 *  - no known-deprecated id may appear in tracked source.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['apps', 'packages', 'scripts', 'supabase/functions', 'n8n'];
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
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.yml',
  '.yaml',
  '.toml',
]);
const MODELS_FILE = 'packages/ai/src/models.ts';

const DEPRECATIONS_URL = 'https://platform.openai.com/docs/deprecations';
/** Ids OpenAI has announced a shutdown for (or a partial one). Dated snapshots (`<id>-2024-…`) match too. */
const DEPRECATED_IDS = [
  'gpt-4o',
  'gpt-4o-mini',
  'whisper-1',
  'gpt-5.4-mini',
  'gpt-5.4-nano',
  'gpt-5.4',
  'gpt-5.2',
];

/**
 * OpenAI-style model ids: `gpt-…`, `text-embedding-…`, `whisper-…`, and quoted o-series ids (`"o3-mini"`).
 * The o-series form must be a whole quoted string so identifiers like `o1` are not mistaken for models.
 */
const MODEL_ID_PATTERN =
  /\b(?:gpt-[a-z0-9][\w.-]*|text-embedding-[\w.-]+|whisper-[\w.-]+)|(?<=["'`\\])o\d+(?:-[\w.]+)*(?=["'`\\])/g;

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

function deprecatedIdFor(id: string): string | undefined {
  return DEPRECATED_IDS.find((deprecated) => id === deprecated || id.startsWith(`${deprecated}-`));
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
    file: 'supabase/functions/transcribe-recording/index.ts',
    pattern: /const TRANSCRIPTION_MODEL = '([^']+)'/g,
    expected: 'transcription',
  },
  ...[
    'n8n/workflows/intern-eod-telegram-department-digest.json',
    'n8n/workflows/intern-weekly-projects-digest-prod.json',
    'n8n/workflows/intern-weekly-projects-digest.json',
  ].map((file) => ({ file, pattern: N8N_LUNA, expected: 'fast' as const })),
];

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

  it('treats dated snapshots of deprecated ids as deprecated, but not other families', () => {
    expect(deprecatedIdFor('gpt-4o-mini-2024-07-18')).toBe('gpt-4o');
    expect(deprecatedIdFor('gpt-5.4-mini')).toBe('gpt-5.4-mini');
    expect(deprecatedIdFor('gpt-5.4-pro')).toBe('gpt-5.4');
    expect(deprecatedIdFor('whisper-1')).toBe('whisper-1');
    expect(deprecatedIdFor('gpt-6-luna')).toBeUndefined();
    expect(deprecatedIdFor('gpt-6.2-sol')).toBeUndefined();
    expect(deprecatedIdFor('gpt-transcribe')).toBeUndefined();
  });

  it('scans the source tree', () => {
    expect(files).toContain(MODELS_FILE);
    expect(files.some((file) => file.startsWith('supabase/migrations/'))).toBe(false);
  });
});

describe('AI model ids', () => {
  it('does not use a deprecated id for any AI_MODELS key', () => {
    for (const [key, id] of Object.entries(AI_MODELS)) {
      expect(deprecatedIdFor(id), `AI_MODELS.${key} = ${id} is deprecated`).toBeUndefined();
    }
  });

  it('has no deprecated model id anywhere in tracked source', () => {
    const offenders: Array<string> = [];
    for (const [file, text] of contents) {
      for (const { id } of findModelIds(text)) {
        if (deprecatedIdFor(id)) offenders.push(`${file}: ${id}`);
      }
    }
    expect(
      offenders,
      `Deprecated OpenAI model ids found. Move to a current model in ${MODELS_FILE}; see ${DEPRECATIONS_URL}`
    ).toEqual([]);
  });

  it('has model ids only in packages/ai/src/models.ts and the allow-listed constants', () => {
    const offenders: Array<string> = [];
    for (const [file, text] of contents) {
      if (file === MODELS_FILE) continue;
      const allowedRanges = ALLOWED_CONSTANTS.filter((entry) => entry.file === file).flatMap(
        (entry) =>
          [...text.matchAll(entry.pattern)].map((match) => {
            const start = (match.index ?? 0) + match[0].indexOf(match[1] ?? '');
            return { start, end: start + (match[1] ?? '').length };
          })
      );
      for (const { id, start, end } of findModelIds(text)) {
        const allowed = allowedRanges.some((range) => start >= range.start && end <= range.end);
        if (!allowed) offenders.push(`${file}: ${id}`);
      }
    }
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
