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
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAdminClient: () => ({
    rpc: mocks.rpc,
    from: mocks.from,
  }),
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
    expect(auditLogged.length).toBeGreaterThan(0);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(secretMessage);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('jane@example.com');
  });
});
