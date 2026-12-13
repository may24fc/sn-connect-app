import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  applicationInsert: vi.fn(),
  applicationSelect: vi.fn(),
  applicationSingle: vi.fn(),
  auditInsert: vi.fn(),
  jobSingle: vi.fn(),
  sendConfirmation: vi.fn(),
  createAdmin: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => mocks.createAdmin(),
}));

vi.mock('@/lib/email', () => ({
  sendApplicationConfirmation: mocks.sendConfirmation,
}));

import { POST } from './route';

const APPLICATION_ID = '11111111-1111-4111-8111-111111111111';

function createRequest(
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): NextRequest {
  return new NextRequest('http://localhost:3000/api/applications', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': '203.0.113.9',
      ...headers,
    },
    body: JSON.stringify({
      full_name: 'Jane Smith',
      email: 'jane@example.com',
      job_posting_id: 'job-1',
      ...overrides,
    }),
  });
}

type RpcArgs = { p_scope: string; p_identifier_hash: string; p_capacity: number };

/** Token-bucket stand-in for consume_api_rate_limit: one bucket per scope + hash. */
function useStatefulBuckets(): void {
  const buckets = new Map<string, number>();
  mocks.rpc.mockImplementation((name: string, args: RpcArgs) => {
    if (name !== 'consume_api_rate_limit') throw new Error(`Unexpected RPC ${name}`);
    const key = `${args.p_scope}:${args.p_identifier_hash}`;
    const left = buckets.get(key) ?? args.p_capacity;
    if (left < 1) {
      return Promise.resolve({
        data: [{ allowed: false, retry_after_seconds: 1200 }],
        error: null,
      });
    }
    buckets.set(key, left - 1);
    return Promise.resolve({ data: [{ allowed: true, retry_after_seconds: 0 }], error: null });
  });
}

describe('POST /api/applications', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.INQUIRY_ABUSE_SECRET = 'test-only-secret';
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    process.env.VERCEL = '';
    mocks.createAdmin.mockReset().mockReturnValue({ rpc: mocks.rpc, from: mocks.from });
    useStatefulBuckets();
    mocks.applicationSingle.mockResolvedValue({ data: { id: APPLICATION_ID }, error: null });
    mocks.applicationSelect.mockReturnValue({ single: mocks.applicationSingle });
    mocks.applicationInsert.mockReturnValue({ select: mocks.applicationSelect });
    mocks.auditInsert.mockResolvedValue({ error: null });
    mocks.jobSingle.mockResolvedValue({ data: { title: 'Engineer' }, error: null });
    mocks.from.mockImplementation((table: string) => {
      if (table === 'job_applications') return { insert: mocks.applicationInsert };
      if (table === 'audit_logs') return { insert: mocks.auditInsert };
      if (table === 'job_postings') {
        return { select: () => ({ eq: () => ({ single: mocks.jobSingle }) }) };
      }
      throw new Error(`Unexpected table ${table}`);
    });
    mocks.sendConfirmation.mockResolvedValue({ sent: true });
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('enqueues a résumé under a fresh generation and sends it in the event, with an id derived from it', async () => {
    const upload = vi.fn().mockResolvedValue({ error: null });
    mocks.createAdmin.mockReturnValue({
      rpc: mocks.rpc,
      from: mocks.from,
      storage: { from: () => ({ upload }) },
    });
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    process.env.INNGEST_EVENT_KEY = 'test-event-key';
    try {
      const form = new FormData();
      form.set('full_name', 'Jane Smith');
      form.set('email', 'jane@example.com');
      form.set('job_posting_id', 'job-1');
      form.set('resume', new File(['%PDF-1.4'], 'cv.pdf', { type: 'application/pdf' }));
      const response = await POST(
        new NextRequest('http://localhost:3000/api/applications', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.9' },
          body: form,
        })
      );

      expect(response.status).toBe(201);
      const row = mocks.applicationInsert.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(row.ai_evaluation_status).toBe('queued');
      expect(row.ai_evaluation_generation).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      const inngestCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/e/'));
      const body = JSON.parse(String((inngestCall?.[1] as RequestInit).body)) as {
        id: string;
        name: string;
        data: Record<string, unknown>;
      };
      expect(body).toMatchObject({
        id: `ats-resume-upload-${row.ai_evaluation_generation}`,
        name: 'ats/resume.upload',
        data: { applicationId: APPLICATION_ID, generation: row.ai_evaluation_generation },
      });
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(process.env, 'INNGEST_EVENT_KEY');
    }
  });

  it('an application without a résumé is not enqueued and has no generation', async () => {
    const response = await POST(createRequest());

    expect(response.status).toBe(201);
    expect(mocks.applicationInsert).toHaveBeenCalledWith(
      expect.objectContaining({ ai_evaluation_status: 'idle', ai_evaluation_generation: null })
    );
  });

  it('returns 429 with Retry-After on the 4th submission from one email in the window', async () => {
    // Distinct IPs so only the email bucket (3/hour) is exhausted.
    for (let i = 1; i <= 3; i += 1) {
      const ok = await POST(createRequest({}, { 'x-forwarded-for': `203.0.113.${i}` }));
      expect(ok.status).toBe(201);
    }
    mocks.applicationInsert.mockClear();

    const response = await POST(createRequest({}, { 'x-forwarded-for': '203.0.113.50' }));
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('1200');
    expect(mocks.applicationInsert).not.toHaveBeenCalled();
  });

  it('returns 429 with Retry-After when the email limiter reports allowed=false', async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ allowed: false, retry_after_seconds: 75 }],
      error: null,
    });

    const response = await POST(createRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('75');
    expect(mocks.applicationInsert).not.toHaveBeenCalled();
  });

  it('returns 429 with Retry-After on the 11th submission from one IP', async () => {
    for (let i = 1; i <= 10; i += 1) {
      const ok = await POST(createRequest({ email: `applicant${i}@example.com` }));
      expect(ok.status).toBe(201);
    }
    mocks.applicationInsert.mockClear();

    const response = await POST(createRequest({ email: 'applicant11@example.com' }));
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBeTruthy();
    expect(mocks.applicationInsert).not.toHaveBeenCalled();
  });

  it('keys buckets on HMAC hashes, never the raw email or IP', async () => {
    await POST(createRequest());

    const calls = mocks.rpc.mock.calls as Array<[string, RpcArgs]>;
    const scopes = calls.map(([, args]) => args.p_scope).sort();
    expect(scopes).toEqual(['application_email_hourly', 'application_ip_hourly']);
    for (const [, args] of calls) {
      expect(args.p_identifier_hash).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('fails closed with 503 and inserts nothing when the rate-limit RPC errors', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'RPC unavailable' } });

    const response = await POST(createRequest());
    expect(response.status).toBe(503);
    expect(mocks.applicationInsert).not.toHaveBeenCalled();
    expect(mocks.auditInsert).not.toHaveBeenCalled();
  });

  it('writes an audit row with operation INSERT, the new record id, and no PII', async () => {
    const response = await POST(createRequest());
    expect(response.status).toBe(201);

    expect(mocks.auditInsert).toHaveBeenCalledTimes(1);
    const payload = mocks.auditInsert.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      operation: 'INSERT',
      table_name: 'job_applications',
      record_id: APPLICATION_ID,
      action: 'public_job_application_submit',
    });
    const metadata = payload.metadata as Record<string, unknown>;
    expect(metadata).toMatchObject({ jobPostingId: 'job-1', hasResume: false });
    expect(metadata).not.toHaveProperty('email');
    expect(metadata).not.toHaveProperty('ipAddress');
    expect(JSON.stringify(payload)).not.toContain('jane@example.com');
    expect(JSON.stringify(payload)).not.toContain('203.0.113.9');
  });

  it('still returns 201 and logs without the error message when the audit insert fails', async () => {
    const secretMessage = 'invalid input syntax for type uuid: "jane@example.com"';
    mocks.auditInsert.mockResolvedValue({ error: { code: '22P02', message: secretMessage } });

    const response = await POST(createRequest());
    expect(response.status).toBe(201);
    expect(mocks.sendConfirmation).toHaveBeenCalled();

    const auditLogged = consoleError.mock.calls.filter((args) =>
      String(args[0]).includes('[audit]')
    );
    expect(auditLogged).toHaveLength(1);
    expect(auditLogged[0]?.[1]).toMatchObject({
      action: 'public_job_application_submit',
      tableName: 'job_applications',
      code: '22P02',
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(secretMessage);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('jane@example.com');
  });

  const hmac = (subject: string) =>
    createHmac('sha256', 'test-only-secret').update(subject).digest('hex');

  function scopesCalled(): Array<string> {
    return (mocks.rpc.mock.calls as Array<[string, RpcArgs]>).map(([, args]) => args.p_scope);
  }

  function resumeRequest(file: File): NextRequest {
    const form = new FormData();
    form.set('full_name', 'Jane Smith');
    form.set('email', 'jane@example.com');
    form.set('job_posting_id', 'job-1');
    form.set('resume', file);
    return new NextRequest('http://localhost:3000/api/applications', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.9' },
      body: form,
    });
  }

  it('denies on the IP limit with 429 and never consumes the email limit', async () => {
    mocks.rpc.mockImplementation((_name: string, args: RpcArgs) =>
      Promise.resolve({
        data: [
          args.p_scope === 'application_ip_hourly'
            ? { allowed: false, retry_after_seconds: 360 }
            : { allowed: true, retry_after_seconds: 0 },
        ],
        error: null,
      })
    );

    const response = await POST(createRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('360');
    expect(scopesCalled()).toEqual(['application_ip_hourly']);
    expect(mocks.applicationInsert).not.toHaveBeenCalled();
  });

  it('fails closed with 503, no RPC and no inserts when the trusted IP is missing', async () => {
    process.env.VERCEL = '1';

    const response = await POST(createRequest({}, { 'x-forwarded-for': '203.0.113.9' }));
    expect(response.status).toBe(503);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.applicationInsert).not.toHaveBeenCalled();
    expect(mocks.auditInsert).not.toHaveBeenCalled();
  });

  it.each([
    ['allowed without retry_after_seconds', { data: [{ allowed: true }], error: null }],
    [
      'two rows',
      {
        data: [
          { allowed: true, retry_after_seconds: 0 },
          { allowed: true, retry_after_seconds: 0 },
        ],
        error: null,
      },
    ],
    ['an empty result', { data: [], error: null }],
    ['a non-boolean allowed', { data: [{ allowed: 'yes', retry_after_seconds: 0 }], error: null }],
  ])(
    'fails closed with 503 and no inserts on a malformed RPC response (%s)',
    async (_label, rpcResult) => {
      mocks.rpc.mockResolvedValue(rpcResult);

      const response = await POST(createRequest());
      expect(response.status).toBe(503);
      expect(mocks.applicationInsert).not.toHaveBeenCalled();
      expect(mocks.auditInsert).not.toHaveBeenCalled();
    }
  );

  it('returns 503 when the admin client cannot be created', async () => {
    mocks.createAdmin.mockImplementation(() => {
      throw new Error('Missing SUPABASE_SERVICE_ROLE_KEY');
    });

    const response = await POST(createRequest());
    expect(response.status).toBe(503);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.applicationInsert).not.toHaveBeenCalled();
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
  });

  it.each([
    ['a bad MIME type', new File(['x'], 'cv.txt', { type: 'text/plain' }), 400],
    [
      'an oversize file',
      new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'cv.pdf', { type: 'application/pdf' }),
      413,
    ],
  ])('consumes the IP token but not the email token for %s', async (_label, file, status) => {
    const response = await POST(resumeRequest(file));

    expect(response.status).toBe(status);
    expect(scopesCalled()).toEqual(['application_ip_hourly']);
    expect(mocks.applicationInsert).not.toHaveBeenCalled();
  });

  it('keys each bucket on the exact HMAC-SHA256 of its subject', async () => {
    await POST(createRequest({ email: 'Jane@Example.com' }));

    const calls = mocks.rpc.mock.calls as Array<[string, RpcArgs & { p_window_seconds: number }]>;
    const byScope = new Map(calls.map(([, args]) => [args.p_scope, args]));
    expect(byScope.get('application_ip_hourly')).toMatchObject({
      p_identifier_hash: hmac('application_ip:203.0.113.9'),
      p_capacity: 10,
      p_window_seconds: 3600,
    });
    expect(byScope.get('application_email_hourly')).toMatchObject({
      p_identifier_hash: hmac('application_email:jane@example.com'),
      p_capacity: 3,
      p_window_seconds: 3600,
    });
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom leaky-value');
      },
    ],
    ['rejects', () => Promise.reject(new Error('boom leaky-value'))],
  ])('still returns 201 and logs no message when the audit insert %s', async (_label, impl) => {
    mocks.auditInsert.mockImplementation(impl);

    const response = await POST(createRequest());
    expect(response.status).toBe(201);
    expect(mocks.sendConfirmation).toHaveBeenCalled();
    const auditLogged = consoleError.mock.calls.filter((args) =>
      String(args[0]).includes('[audit] write failed')
    );
    expect(auditLogged).toHaveLength(1);
    expect(auditLogged[0]?.[1]).toMatchObject({ code: 'unexpected' });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('leaky-value');
  });
});
