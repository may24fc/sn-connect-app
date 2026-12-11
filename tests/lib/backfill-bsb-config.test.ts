// @vitest-environment node

import { afterEach, describe, expect, it } from 'vitest';
import {
  BackfillConfigError,
  OPENAI_DEFAULT_BASE_URL,
  parseArgs,
  resolveTarget,
} from '../../scripts/ai/backfill-bsb-config';

/**
 * Review round 1, S3 and S4: the backfill's target comes from the selected env file only, a
 * remote target must be the expected project, and every error is a fixed message that never
 * echoes an argument, a file line or upstream text. All values below are fictional.
 */

const REF = 'abcdefghijklmnopqrst';
const OTHER_REF = 'tsrqponmlkjihgfedcba';
const LOCAL_FILE = [
  'NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321',
  'SUPABASE_SERVICE_ROLE_KEY=local-service-key-placeholder', // credential-check-allow: fictional
].join('\n');
const PROD_FILE = [
  `NEXT_PUBLIC_SUPABASE_URL=https://${REF}.supabase.co`,
  'SUPABASE_SERVICE_ROLE_KEY=prod-service-key-placeholder', // credential-check-allow: fictional
  'OPENAI_API_KEY=openai-key-placeholder', // credential-check-allow: fictional
].join('\n');

function code(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof BackfillConfigError ? error.code : 'other';
  }
}

describe('parseArgs (S4: fixed messages)', () => {
  it('parses every flag', () => {
    expect(
      parseArgs([
        '--',
        '--apply',
        '--confirm-prod',
        '--json',
        '--verify',
        '--limit=25',
        '--env-file=.env.local.prodops',
        `--project-ref=${REF}`,
      ])
    ).toMatchObject({
      apply: true,
      confirmProd: true,
      json: true,
      verify: true,
      limit: 25,
      envFile: '.env.local.prodops',
      projectRef: REF,
      sourceIds: null,
    });
  });

  it('is a stale-note run unless --verify is given', () => {
    expect(parseArgs([]).verify).toBe(false);
  });

  it('parses --source-ids, lowercased and de-duplicated', () => {
    const id = '00000000-0000-4000-8000-0000000000AA';
    expect(parseArgs([`--source-ids=${id},${id.toLowerCase()}`]).sourceIds).toEqual([
      id.toLowerCase(),
    ]);
  });

  it.each([
    ['--bogus=sensitive-value-123', 'unknown_argument'],
    ['--apply=yes', 'unknown_argument'],
    ['sensitive-value-123', 'unknown_argument'],
    ['--env-file=../../secrets/sensitive-value-123', 'unknown_argument'],
    ['--limit=0', 'bad_limit'],
    ['--limit=1001', 'bad_limit'],
    ['--source-ids=sensitive-value-123', 'bad_source_ids'],
    ['--project-ref=sensitive-value-123', 'bad_project_ref'],
  ])('refuses %s with a fixed message that never echoes it', (arg, expected) => {
    let message = '';
    try {
      parseArgs([arg]);
    } catch (error) {
      expect(error).toBeInstanceOf(BackfillConfigError);
      expect((error as BackfillConfigError).code).toBe(expected);
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('sensitive-value-123');
  });
});

describe('resolveTarget (S3: credentials from the selected file only)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('ignores conflicting inherited credentials: the file decides the target', () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = `https://${OTHER_REF}.supabase.co`;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'inherited-key-placeholder';
    process.env.OPENAI_API_KEY = 'inherited-openai-placeholder';
    const target = resolveTarget(parseArgs([]), LOCAL_FILE, null);
    expect(target).toMatchObject({ local: true, host: '127.0.0.1:55321', openAiKey: null });
    expect(target.serviceKey).toBe('local-service-key-placeholder');
  });

  it('R2-S4: pins the OpenAI endpoint, ignoring OPENAI_BASE_URL from the shell or the file', () => {
    process.env.OPENAI_BASE_URL = 'https://inherited-proxy.example.test/v1';
    const args = parseArgs(['--env-file=.env.local.prodops', '--apply', '--confirm-prod']);
    const fileWithUrl = `${PROD_FILE}\nOPENAI_BASE_URL=https://file-proxy.example.test/v1`;
    for (const target of [
      resolveTarget(args, PROD_FILE, REF),
      resolveTarget(args, fileWithUrl, REF),
      resolveTarget(parseArgs([]), LOCAL_FILE, null),
    ]) {
      expect(target.openAiBaseUrl).toBe(OPENAI_DEFAULT_BASE_URL);
    }
    expect(OPENAI_DEFAULT_BASE_URL).toBe('https://api.openai.com/v1');
  });

  it('never borrows an inherited OpenAI key for an apply', () => {
    process.env.OPENAI_API_KEY = 'inherited-openai-placeholder';
    expect(code(() => resolveTarget(parseArgs(['--apply']), LOCAL_FILE, null))).toBe(
      'openai_key_missing'
    );
  });

  it('refuses a file without the Supabase credentials, even when the shell has them', () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:55321';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'inherited-key-placeholder';
    expect(code(() => resolveTarget(parseArgs([]), 'OTHER=1', null))).toBe('env_missing');
  });

  it('accepts the expected production project for a dry run', () => {
    const args = parseArgs(['--env-file=.env.local.prodops']);
    expect(resolveTarget(args, PROD_FILE, `${REF}\n`)).toMatchObject({
      local: false,
      host: `${REF}.supabase.co`,
    });
    expect(
      resolveTarget(
        parseArgs(['--env-file=.env.local.prodops', `--project-ref=${REF}`]),
        PROD_FILE,
        null
      ).local
    ).toBe(false);
  });

  it.each([
    ['a remote URL in a non-prodops file', [], REF, 'remote_needs_prod_env'],
    [
      'no linked project and no --project-ref',
      ['--env-file=.env.local.prodops'],
      null,
      'remote_needs_project',
    ],
    [
      'a different project than the linked one',
      ['--env-file=.env.local.prodops'],
      OTHER_REF,
      'remote_wrong_project',
    ],
    [
      'an apply without --confirm-prod',
      ['--env-file=.env.local.prodops', '--apply'],
      REF,
      'prod_apply_needs_confirm',
    ],
    [
      'fake embeddings',
      ['--env-file=.env.local.prodops', '--fake-embeddings'],
      REF,
      'fake_embeddings_local_only',
    ],
    [
      'source ids',
      ['--env-file=.env.local.prodops', '--source-ids=00000000-0000-4000-8000-000000000001'],
      REF,
      'source_ids_local_only',
    ],
  ])('refuses production with %s', (_label, argv, linked, expected) => {
    expect(
      code(() =>
        resolveTarget(parseArgs(argv as Array<string>), PROD_FILE, linked as string | null)
      )
    ).toBe(expected);
  });

  it('refuses a look-alike host for the expected project', () => {
    const file = PROD_FILE.replace(`${REF}.supabase.co`, `${REF}.supabase.co.example.test`);
    expect(code(() => resolveTarget(parseArgs(['--env-file=.env.local.prodops']), file, REF))).toBe(
      'remote_wrong_project'
    );
  });

  it('allows a confirmed production apply with the OpenAI key from the file', () => {
    const args = parseArgs(['--env-file=.env.local.prodops', '--apply', '--confirm-prod']);
    expect(resolveTarget(args, PROD_FILE, REF).openAiKey).toBe('openai-key-placeholder');
  });
});
