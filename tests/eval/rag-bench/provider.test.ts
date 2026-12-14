// Rules 5 and 6: the pinned provider endpoint and the closed list of error labels. No model calls,
// no database, no network: the launchers are spawned only to see them refuse before doing anything.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CompleteJsonError } from '@hr-portal/ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeadlineError } from './deadline';
import { BenchStageError, STAGE_ERROR_LABELS, brandLocalClient, seed } from './local-db';
import {
  ENDPOINT_OVERRIDE,
  OPENAI_PINNED_BASE_URL,
  ProviderEndpointRefused,
  assertPinnedEndpoint,
  endpointOverrides,
  pinned,
} from './provider';
import {
  RUNNER_ERROR_LABELS,
  type StepEvidence,
  allowlistedLabel,
  errorLabel,
  stepFailure,
} from './runner';

// Fictional marker words standing in for a provider message, an endpoint value or a key.
const SECRET_VALUE_MARKER = 'fakekey_marker_plain_words_0000';
const HOST_VALUE_MARKER = 'proxy-host-marker.example';
const PROVIDER_TEXT_MARKER = 'provider_echo_marker_plain_words';

const LAUNCHERS = ['eval-rag-bench.mjs', 'eval-rag-live.mjs'];
const ROOT = path.resolve(__dirname, '../../..');

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('endpointOverrides (rule 5)', () => {
  it.each([
    'OPENAI_BASE_URL',
    'OPENAI_API_BASE',
    'OPENAI_PROXY',
    'OPENAI_BASE',
    'OPENAI_HOST',
    'OPENAI_ENDPOINT',
    'OPENAI_URL',
    'OPENAI_API_URL_BASE',
    'openai_base_url',
    'OpenAI_Proxy',
  ])('names %s when it is set', (name) => {
    expect(endpointOverrides({ [name]: HOST_VALUE_MARKER })).toEqual([name]);
  });

  it.each([
    'OPENAI_API_KEY',
    'OPENAI_ORG_ID',
    'OPENAI_PROJECT',
    'OPENAI_MODEL',
    'PATH',
    'MY_OPENAI_BASE_URL',
  ])('does not match %s', (name) => {
    expect(endpointOverrides({ [name]: 'value' })).toEqual([]);
  });

  it('ignores empty and whitespace-only values', () => {
    expect(
      endpointOverrides({ OPENAI_BASE_URL: '', OPENAI_PROXY: '   ', OPENAI_HOST: undefined })
    ).toEqual([]);
  });

  it('returns sorted names, never values', () => {
    const found = endpointOverrides({
      OPENAI_PROXY: HOST_VALUE_MARKER,
      OPENAI_BASE_URL: HOST_VALUE_MARKER,
      OPENAI_API_KEY: SECRET_VALUE_MARKER,
      OPENAI_API_BASE: HOST_VALUE_MARKER,
    });
    expect(found).toEqual(['OPENAI_API_BASE', 'OPENAI_BASE_URL', 'OPENAI_PROXY']);
    expect(JSON.stringify(found)).not.toContain(HOST_VALUE_MARKER);
  });

  it('reads process.env by default', () => {
    vi.stubEnv('OPENAI_BASE_URL', HOST_VALUE_MARKER);
    expect(endpointOverrides()).toContain('OPENAI_BASE_URL');
    vi.stubEnv('OPENAI_BASE_URL', '');
    expect(endpointOverrides()).not.toContain('OPENAI_BASE_URL');
  });

  it('the pattern is the one the launchers use', () => {
    for (const launcher of LAUNCHERS) {
      const source = readFileSync(path.join(ROOT, 'scripts/ai', launcher), 'utf8');
      expect(source, launcher).toContain(ENDPOINT_OVERRIDE.source);
    }
  });

  it('pins the official endpoint', () => {
    expect(OPENAI_PINNED_BASE_URL).toBe('https://api.openai.com/v1');
  });
});

describe('assertPinnedEndpoint and pinned (rule 5)', () => {
  it('passes with no override and throws ProviderEndpointRefused with one', () => {
    expect(() => assertPinnedEndpoint({ OPENAI_API_KEY: 'x' })).not.toThrow();
    expect(() => assertPinnedEndpoint({ OPENAI_BASE_URL: HOST_VALUE_MARKER })).toThrow(
      ProviderEndpointRefused
    );
  });

  it('carries a fixed message with neither the names nor the values', () => {
    try {
      assertPinnedEndpoint({
        OPENAI_BASE_URL: HOST_VALUE_MARKER,
        OPENAI_PROXY: SECRET_VALUE_MARKER,
      });
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain(HOST_VALUE_MARKER);
      expect(message).not.toContain(SECRET_VALUE_MARKER);
      expect(message).not.toContain('OPENAI_PROXY');
      expect(message).not.toContain('OPENAI_BASE_URL=');
      expect((error as Error).name).toBe('ProviderEndpointRefused');
      expect((error as ProviderEndpointRefused).reason).toBe('endpoint_override');
      return;
    }
    throw new Error('should have refused');
  });

  it('pinned re-checks before EVERY call: an override set after wrapping still refuses', async () => {
    const inner = vi.fn(async (n: number) => n + 1);
    const wrapped = pinned(inner);
    expect(await wrapped(1)).toBe(2);
    vi.stubEnv('OPENAI_BASE_URL', HOST_VALUE_MARKER);
    expect(() => wrapped(2)).toThrow(ProviderEndpointRefused);
    expect(inner).toHaveBeenCalledTimes(1);
    vi.stubEnv('OPENAI_BASE_URL', '');
    expect(await wrapped(3)).toBe(4);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('pinned refuses before an async generator is even created', () => {
    const inner = vi.fn(async function* () {
      yield 1;
    });
    const wrapped = pinned(inner);
    vi.stubEnv('OPENAI_PROXY', HOST_VALUE_MARKER);
    expect(() => wrapped()).toThrow(ProviderEndpointRefused);
    expect(inner).not.toHaveBeenCalled();
  });

  it('pinned passes arguments and the result through untouched', async () => {
    const wrapped = pinned((a: string, b: number) => `${a}:${b}`);
    expect(wrapped('x', 2)).toBe('x:2');
  });

  it('the bench wraps its model calls with pinned (static)', () => {
    const bench = readFileSync(path.join(__dirname, 'bench.eval.ts'), 'utf8');
    expect(bench).toMatch(/pinned\(/);
    expect(bench).toMatch(/assertPinnedEndpoint\(/);
  });
});

describe('both launchers refuse an endpoint override (rule 5)', () => {
  const run = (launcher: string, extra: Record<string, string>, ...args: Array<string>) =>
    spawnSync(process.execPath, [path.join(ROOT, 'scripts/ai', launcher), ...args], {
      env: { ...process.env, CI: '', ...extra },
      encoding: 'utf8',
      timeout: 30_000,
    });

  it.each(LAUNCHERS)('%s exits 1 for an override and never prints name or value', (launcher) => {
    for (const name of ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'openai_proxy']) {
      const out = run(launcher, { [name]: HOST_VALUE_MARKER }, '--estimate');
      expect(out.status, `${launcher} ${name}`).toBe(1);
      expect(out.stderr).toMatch(/endpoint overrides are refused/i);
      expect(out.stderr).not.toContain(HOST_VALUE_MARKER);
      expect(out.stdout).not.toContain(HOST_VALUE_MARKER);
      // It stops before launching the test runner.
      expect(out.stdout).not.toMatch(/vitest/i);
    }
  });

  it.each(LAUNCHERS)('%s ignores an empty override (it gets past the check)', (launcher) => {
    // `--debug-text` in CI is a refusal that comes AFTER the endpoint check: reaching it proves the
    // endpoint check passed for an empty value, and it launches nothing.
    const out = spawnSync(
      process.execPath,
      [path.join(ROOT, 'scripts/ai', launcher), '--debug-text'],
      {
        env: { ...process.env, CI: 'true', OPENAI_BASE_URL: '' },
        encoding: 'utf8',
        timeout: 30_000,
      }
    );
    expect(out.status).toBe(1);
    expect(out.stderr).not.toMatch(/endpoint overrides are refused/i);
    expect(out.stderr).toMatch(/never allowed in CI/);
  });
});

describe('errorLabel maps to a closed list (rule 6)', () => {
  const ALLOWED = new Set(RUNNER_ERROR_LABELS);

  it('an unknown CompleteJsonError reason becomes step_failed, a known one stays', () => {
    expect(errorLabel(new CompleteJsonError('invalid_shape'))).toBe('provider_invalid_shape');
    const odd = Object.assign(new Error(PROVIDER_TEXT_MARKER), {
      name: 'CompleteJsonError',
      reason: `made_up ${PROVIDER_TEXT_MARKER}`,
    });
    expect(errorLabel(odd)).toBe('step_failed');
  });

  it('an unknown DeadlineError label becomes step_failed, a known one stays', () => {
    expect(errorLabel(new DeadlineError('stream'))).toBe('timeout_stream');
    expect(errorLabel(new DeadlineError('step'))).toBe('timeout_step');
    expect(errorLabel(new DeadlineError(PROVIDER_TEXT_MARKER))).toBe('step_failed');
    expect(errorLabel(new DeadlineError('x'.repeat(40)))).toBe('step_failed');
  });

  it('a status outside the allowlist becomes provider_error_other; 429 stays', () => {
    expect(errorLabel({ status: 429 })).toBe('provider_error_429');
    expect(errorLabel({ status: 503 })).toBe('provider_error_503');
    expect(errorLabel({ status: 418 })).toBe('provider_error_other');
    expect(errorLabel({ status: 999 })).toBe('provider_error_other');
    expect(errorLabel({ status: 0 })).toBe('provider_error_other');
    expect(errorLabel({ status: -1 })).toBe('provider_error_other');
  });

  it('a non-integer or non-number status is an ordinary step failure', () => {
    expect(errorLabel({ status: 4.5 })).toBe('step_failed');
    expect(errorLabel({ status: '429' })).toBe('step_failed');
  });

  it('ProviderEndpointRefused maps to endpoint_override', () => {
    expect(errorLabel(new ProviderEndpointRefused())).toBe('endpoint_override');
  });

  it('other thrown values map to step_failed and never echo their message', () => {
    for (const thrown of [
      new Error(`${SECRET_VALUE_MARKER} in the request`),
      `${SECRET_VALUE_MARKER}`,
      { message: SECRET_VALUE_MARKER },
      null,
      undefined,
      42,
    ]) {
      const label = errorLabel(thrown);
      expect(ALLOWED.has(label), String(label)).toBe(true);
      expect(label).not.toContain(SECRET_VALUE_MARKER);
    }
  });

  it('every label errorLabel can produce is on the closed list', () => {
    const produced = [
      errorLabel(new DeadlineError('stream')),
      errorLabel(new CompleteJsonError('refused')),
      errorLabel({ status: 500 }),
      errorLabel({ status: 1 }),
      errorLabel(new ProviderEndpointRefused()),
      errorLabel({ name: 'EmbedCacheMiss' }),
      errorLabel({ name: 'RetrievalError' }),
      errorLabel(new Error('x')),
    ];
    for (const label of produced) expect(ALLOWED.has(label), label).toBe(true);
  });

  it('the list has no free-text member: every entry is a lowercase snake label', () => {
    for (const label of RUNNER_ERROR_LABELS) expect(label).toMatch(/^[a-z][a-z0-9_]{0,40}$/);
    expect(new Set(RUNNER_ERROR_LABELS).size).toBe(RUNNER_ERROR_LABELS.length);
  });

  it('allowlistedLabel keeps a listed label and replaces anything else', () => {
    expect(allowlistedLabel('timeout_step')).toBe('timeout_step');
    expect(allowlistedLabel(`${PROVIDER_TEXT_MARKER} said no`)).toBe('step_failed');
    expect(allowlistedLabel('')).toBe('step_failed');
  });
});

describe('stepFailure passes only allowlisted labels (rule 6)', () => {
  const outcome = (status: string) => ({ status }) as unknown as StepEvidence['outcome'];

  it('free text in evidence.error becomes step_failed, a listed label passes', () => {
    expect(stepFailure({ error: 'timeout_step', outcome: null })).toBe('timeout_step');
    const label = stepFailure({
      error: `${PROVIDER_TEXT_MARKER} refused the request`,
      outcome: null,
    });
    expect(label).toBe('step_failed');
    expect(label).not.toContain(PROVIDER_TEXT_MARKER);
  });

  it('a known failure status maps to turn_<status>, an unknown one to turn_failed', () => {
    expect(stepFailure({ error: null, outcome: outcome('aborted') })).toBe('turn_aborted');
    expect(stepFailure({ error: null, outcome: outcome('error') })).toBe('turn_error');
    expect(stepFailure({ error: null, outcome: outcome('mystery') })).toBe('turn_failed');
    expect(stepFailure({ error: null, outcome: outcome(`${PROVIDER_TEXT_MARKER}`) })).toBe(
      'turn_failed'
    );
    expect(stepFailure({ error: null, outcome: outcome('') })).toBe('turn_failed');
  });

  it('a completed or delegated turn is not a failure', () => {
    expect(stepFailure({ error: null, outcome: outcome('complete') })).toBeNull();
    expect(stepFailure({ error: null, outcome: outcome('delegated') })).toBeNull();
  });
});

describe('setup failures carry fixed stage labels (rule 6)', () => {
  it('the stage labels are exactly sign_in_failed and seed_embedding_failed', () => {
    expect([...STAGE_ERROR_LABELS]).toEqual(['sign_in_failed', 'seed_embedding_failed']);
  });

  it('BenchStageError carries its label and a fixed message', () => {
    for (const label of STAGE_ERROR_LABELS) {
      const error = new BenchStageError(label);
      expect(error.label).toBe(label);
      expect(error.name).toBe('BenchStageError');
      expect(error.message.length).toBeGreaterThan(0);
      expect(error.message).not.toContain(SECRET_VALUE_MARKER);
    }
  });

  it('the signIn wrapper never shows the helper message (static)', () => {
    const source = readFileSync(path.join(__dirname, 'local-db.ts'), 'utf8');
    const start = source.indexOf('signIn: async (role)');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf('\n    },', start));
    // Every failure (the helper's, the session read, the guarded setSession) lands in that catch.
    expect(body.indexOf('try {')).toBeGreaterThan(-1);
    expect(body.indexOf('rls.signInAs(role)')).toBeGreaterThan(body.indexOf('try {'));
    expect(body.indexOf('auth.setSession(')).toBeLessThan(body.indexOf('catch {'));
    expect(body).not.toMatch(/\.message|String\(error\)|cause/);
    expect(body).toMatch(/catch \{/);
    expect(body).toMatch(/new BenchStageError\('sign_in_failed'\)/);
    // The catch has no binding, so the helper's error cannot be read or rethrown.
    expect(body).not.toMatch(/catch \(/);
  });

  it('a seed embedding failure becomes seed_embedding_failed and hides the provider message', async () => {
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'POST') {
        return new Response(JSON.stringify({ id: 'doc-1' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = brandLocalClient('http://127.0.0.1:54321', 'service-key-plain', fetchImpl, {});
    const corpus = {
      generatorVersion: 'test/1',
      evalToday: '2026-12-01',
      notes: [],
      documents: [
        {
          key: 'doc:policy',
          title: 'Travel Policy',
          accessLevel: 'all',
          text: 'Staff book travel through the portal. Keep receipts for thirty days.',
        },
      ],
      facts: [],
    } as never;
    const failing = async () => {
      throw new Error(`${PROVIDER_TEXT_MARKER} ${SECRET_VALUE_MARKER}`);
    };
    const error = await seed(client, corpus, 'a'.repeat(64), failing as never).then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(error).toBeInstanceOf(BenchStageError);
    expect((error as BenchStageError).label).toBe('seed_embedding_failed');
    expect(error?.message).not.toContain(PROVIDER_TEXT_MARKER);
    expect(error?.message).not.toContain(SECRET_VALUE_MARKER);
  });
});
