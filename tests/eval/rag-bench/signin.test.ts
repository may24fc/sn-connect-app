// connectLocal().signIn, behaviourally: the RLS helper and the env loader are replaced by fakes, and
// the guarded client's transport by a fake `fetch` that behaves like a real one with
// redirect: 'error' (a 3xx rejects). No database, no network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BenchStageError, BenchTargetError, connectLocal } from './local-db';

const URL_OK = 'http://127.0.0.1:54321';
const SECRET_MARKER = 'provider_secret_marker_plain_words';
const USER_ID = '11111111-1111-4111-8111-111111111111';

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
// A structurally valid access token that has not expired (so setSession verifies it with getUser).
const ACCESS = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
  sub: USER_ID,
  exp: Math.floor(Date.now() / 1000) + 3600,
})}.sig`;

const env = { url: URL_OK, anonKey: 'anon-key-plain', serviceRoleKey: 'service-key-plain' };
const state = {
  env: { ...env } as typeof env,
  signInAs: vi.fn(),
};

vi.mock('../../../scripts/e2e/local-supabase-env.mjs', () => ({
  loadLocalSupabaseEnv: () => state.env,
}));
vi.mock('../../rls/local-supabase', () => ({
  SAMPLE_ACCOUNTS: { admin: 'admin@example.test', employee: 'employee@example.test' },
  signInAs: (role: string) => state.signInAs(role),
}));

const signed = (
  userId = USER_ID,
  session: unknown = { access_token: ACCESS, refresh_token: 'r' }
) => ({
  client: { auth: { getSession: async () => ({ data: { session } }) } },
  userId,
});

interface Call {
  url: string;
  init?: RequestInit;
}
/** A fake `fetch` honouring redirect: 'error' like the real one: a 3xx response rejects. */
function fakeFetch(respond: (url: string) => Response, calls: Array<Call>): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const response = respond(url);
    if (response.status >= 300 && response.status < 400 && init?.redirect === 'error')
      throw new TypeError('redirect mode is set to error');
    return response;
  }) as unknown as typeof fetch;
}
const userResponse = (id = USER_ID) =>
  new Response(
    JSON.stringify({ id, aud: 'authenticated', role: 'authenticated', email: 'a@b.c' }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }
  );
const redirect = () =>
  new Response(null, { status: 302, headers: { location: 'http://evil.example/' } });

const failure = async (fn: () => Promise<unknown>): Promise<Error> => {
  try {
    await fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error('should have failed');
};

beforeEach(() => {
  // The CI guard in connectLocal is correct and stays on: these tests run with CI unset (as on a
  // developer machine), whatever the environment they are launched from.
  vi.stubEnv('CI', '');
  state.env = { ...env };
  state.signInAs = vi.fn(async () => signed());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('connectLocal().signIn', () => {
  it('signs in through the helper, then returns the GUARDED client and the helper user id', async () => {
    const calls: Array<Call> = [];
    vi.stubGlobal(
      'fetch',
      fakeFetch(() => userResponse(), calls)
    );
    const db = await connectLocal('unused');
    const user = await db.signIn('admin');
    expect(state.signInAs).toHaveBeenCalledWith('admin');
    expect(user.userId).toBe(USER_ID);
    // setSession verified the token against the canonical loopback origin, redirects refused.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.url.startsWith(`${URL_OK}/auth/v1/`))).toBe(true);
    expect(calls.every((c) => c.init?.redirect === 'error')).toBe(true);
    // Every later request of the returned client is guarded too.
    calls.length = 0;
    await user.client.from('bsb_okf_sources').select('id');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.startsWith(`${URL_OK}/rest/v1/`)).toBe(true);
    expect(calls[0]?.init?.redirect).toBe('error');
  });

  it('a 3xx while the guarded client verifies the session fails sign-in with the fixed label', async () => {
    const calls: Array<Call> = [];
    vi.stubGlobal(
      'fetch',
      fakeFetch(() => redirect(), calls)
    );
    const db = await connectLocal('unused');
    const error = await failure(() => db.signIn('admin'));
    expect(error).toBeInstanceOf(BenchStageError);
    expect((error as BenchStageError).label).toBe('sign_in_failed');
    // The redirect was refused at the transport: only the one request, nothing followed.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.url.startsWith(`${URL_OK}/`))).toBe(true);
    expect(error.message).not.toContain('evil.example');
    expect(error.message).not.toContain(ACCESS);
  });

  it('a user id that differs from the helper user is refused', async () => {
    vi.stubGlobal(
      'fetch',
      fakeFetch(() => userResponse('99999999-9999-4999-8999-999999999999'), [])
    );
    const db = await connectLocal('unused');
    const error = await failure(() => db.signIn('employee'));
    expect((error as BenchStageError).label).toBe('sign_in_failed');
  });

  it('a helper that throws, with a provider message, is the fixed label and echoes nothing', async () => {
    vi.stubGlobal(
      'fetch',
      fakeFetch(() => userResponse(), [])
    );
    state.signInAs = vi.fn(async () => {
      throw new Error(`Invalid login: ${SECRET_MARKER}`);
    });
    const db = await connectLocal('unused');
    const error = await failure(() => db.signIn('admin'));
    expect(error).toBeInstanceOf(BenchStageError);
    expect((error as BenchStageError).label).toBe('sign_in_failed');
    expect(error.message).not.toContain(SECRET_MARKER);
    expect(String((error as { cause?: unknown }).cause ?? '')).not.toContain(SECRET_MARKER);
  });

  it('a helper session with no session, or a rejected token, is the fixed label', async () => {
    vi.stubGlobal(
      'fetch',
      fakeFetch(() => new Response(JSON.stringify({ msg: SECRET_MARKER }), { status: 401 }), [])
    );
    const db = await connectLocal('unused');
    state.signInAs = vi.fn(async () => signed(USER_ID, null));
    expect(((await failure(() => db.signIn('admin'))) as BenchStageError).label).toBe(
      'sign_in_failed'
    );
    state.signInAs = vi.fn(async () => signed());
    const rejected = await failure(() => db.signIn('admin'));
    expect((rejected as BenchStageError).label).toBe('sign_in_failed');
    expect(rejected.message).not.toContain(SECRET_MARKER);
  });

  it('never prints the tokens: no console output carries them, on success or failure', async () => {
    // (The SDK itself warns about multiple auth clients; only token content matters here.)
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined)
    );
    vi.stubGlobal(
      'fetch',
      fakeFetch(() => userResponse(), [])
    );
    const db = await connectLocal('unused');
    await db.signIn('admin');
    vi.stubGlobal(
      'fetch',
      fakeFetch(() => redirect(), [])
    );
    await failure(() => db.signIn('admin'));
    const printed = spies.flatMap((spy) => spy.mock.calls.flat()).map((v) => String(v));
    vi.restoreAllMocks();
    for (const text of printed) {
      expect(text).not.toContain(ACCESS);
      expect(text).not.toContain('access_token');
      expect(text).not.toContain('refresh_token');
    }
  });
});

describe('connectLocal target validation precedes any sign-in', () => {
  it('refuses when CI is set, before any environment is loaded or any sign-in is attempted', async () => {
    vi.stubEnv('CI', 'true');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const error = await failure(() => connectLocal('unused'));
    expect(error).toBeInstanceOf(BenchTargetError);
    expect((error as BenchTargetError).reason).toBe('ci');
    expect(state.signInAs).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a non-loopback environment URL is refused before the helper is touched', async () => {
    state.env = { ...env, url: 'https://example.com' };
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const error = await failure(() => connectLocal('unused'));
    expect(error).toBeInstanceOf(BenchTargetError);
    expect(state.signInAs).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
