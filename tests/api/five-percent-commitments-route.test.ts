import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Result = { data: unknown; error: unknown };
type Call = { method: string; args: Array<unknown> };

/** Chainable PostgREST stand-in: records every call and answers awaits from a queue. */
function fakeSupabase(results: Array<Result>, user: { id: string } | null = { id: 'user-1' }) {
  const calls: Array<Call> = [];
  const queue = [...results];
  const builder: Record<string, unknown> = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === 'then') {
          const result = queue.shift() ?? { data: null, error: null };
          return (resolve: (value: Result) => void) => resolve(result);
        }
        return (...args: Array<unknown>) => {
          calls.push({ method: prop, args });
          return builder;
        };
      },
    }
  );

  return {
    calls,
    client: {
      auth: { getUser: async () => ({ data: { user }, error: null }) },
      from: (table: string) => {
        calls.push({ method: 'from', args: [table] });
        return builder;
      },
    },
  };
}

const mocks = vi.hoisted(() => ({
  server: null as unknown,
  admin: null as unknown,
  logActivity: vi.fn(),
  enforceRateLimit: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => mocks.server,
  createSupabaseAdminClient: () => mocks.admin,
}));
vi.mock('@/lib/audit', () => ({ logActivity: mocks.logActivity }));
vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { exports: { scope: 'exports', capacity: 30, windowSeconds: 600 } },
  enforceRateLimit: mocks.enforceRateLimit,
}));

const commitmentsRoute = await import(
  '../../apps/web/src/app/api/performance/five-percent-reflections/commitments/route'
);
const reportRoute = await import(
  '../../apps/web/src/app/api/performance/five-percent-reflections/commitments/report/route'
);

const REFLECTION_ID = '11111111-1111-4111-8111-111111111111';
const segment = { params: Promise.resolve({}) };
const row = {
  id: REFLECTION_ID,
  user_id: 'user-1',
  month_key: '2026-11',
  work_action: 'Ship it',
  family_action: 'Call home',
  personal_action: 'Sleep by 11',
  work_action_completed_at: null,
  family_action_completed_at: null,
  personal_action_completed_at: null,
};
const roleResult = (role: string): Result => ({ data: { role }, error: null });

function patch(body: unknown) {
  return commitmentsRoute.PATCH(
    new NextRequest('http://localhost/api/performance/five-percent-reflections/commitments', {
      method: 'PATCH',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }),
    segment
  );
}

function calledWith(calls: Array<Call>, method: string) {
  return calls.filter((call) => call.method === method).map((call) => call.args);
}

describe('PATCH /api/performance/five-percent-reflections/commitments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.admin = fakeSupabase([]).client;
  });

  it("ticks off the caller's own commitment", async () => {
    const server = fakeSupabase([
      roleResult('employee'),
      { data: row, error: null },
      { data: { ...row, work_action_completed_at: '2026-12-03T01:00:00.000Z' }, error: null },
    ]);
    mocks.server = server.client;

    const response = await patch({ reflectionId: REFLECTION_ID, area: 'work', completed: true });

    expect(response.status).toBe(200);
    const [update] = calledWith(server.calls, 'update');
    expect(Object.keys(update?.[0] as object)).toEqual([
      'work_action_completed_at',
      'work_action_archived_at',
      'work_action_missed_reason',
    ]);
    expect(calledWith(server.calls, 'eq')).toContainEqual(['user_id', 'user-1']);
    const payload = (await response.json()) as {
      data: { items: Array<{ area: string; completedAt: string | null }> };
    };
    expect(payload.data.items.find((c) => c.area === 'work')?.completedAt).toBe(
      '2026-12-03T01:00:00.000Z'
    );
    expect(mocks.logActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'complete_five_percent_commitment',
        recordId: REFLECTION_ID,
      })
    );
  });

  it("returns 404 for a reflection the caller doesn't own, without updating", async () => {
    const server = fakeSupabase([roleResult('admin'), { data: null, error: null }]);
    mocks.server = server.client;

    const response = await patch({ reflectionId: REFLECTION_ID, area: 'family', completed: true });

    expect(response.status).toBe(404);
    expect(calledWith(server.calls, 'update')).toEqual([]);
  });

  it('keeps the original completion time when the state is unchanged', async () => {
    const server = fakeSupabase([
      roleResult('employee'),
      { data: { ...row, personal_action_completed_at: '2026-12-01T00:00:00.000Z' }, error: null },
    ]);
    mocks.server = server.client;

    const response = await patch({
      reflectionId: REFLECTION_ID,
      area: 'personal',
      completed: true,
    });

    expect(response.status).toBe(200);
    expect(calledWith(server.calls, 'update')).toEqual([]);
  });

  it('rejects unknown areas and signed-out callers', async () => {
    mocks.server = fakeSupabase([roleResult('employee')]).client;
    expect(
      (await patch({ reflectionId: REFLECTION_ID, area: 'health', completed: true })).status
    ).toBe(400);

    mocks.server = fakeSupabase([], null).client;
    expect(
      (await patch({ reflectionId: REFLECTION_ID, area: 'work', completed: true })).status
    ).toBe(401);
  });

  const REASON = 'Ran out of time after the product launch.';

  it('archives only commitments that are past due, with a validated reason', async () => {
    // Not past due yet: the deadline of a reflection two months ahead has not passed.
    const nextMonth = new Date();
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    const future = { ...row, month_key: nextMonth.toISOString().slice(0, 7) };
    const notDue = fakeSupabase([roleResult('employee'), { data: future, error: null }]);
    mocks.server = notDue.client;
    const tooEarly = await patch({
      reflectionId: REFLECTION_ID,
      area: 'work',
      action: 'archive',
      reason: REASON,
    });
    expect(tooEarly.status).toBe(409);
    expect(calledWith(notDue.calls, 'update')).toEqual([]);

    mocks.server = fakeSupabase([roleResult('employee')]).client;
    const tooShort = await patch({
      reflectionId: REFLECTION_ID,
      area: 'work',
      action: 'archive',
      reason: 'busy',
    });
    expect(tooShort.status).toBe(400);

    vi.stubEnv('FIVE_PERCENT_COMMITMENT_TRACKING_START_MONTH', '2000-01');
    const pastDue = { ...row, month_key: '2025-01' };
    const overdue = fakeSupabase([
      roleResult('employee'),
      { data: pastDue, error: null },
      {
        data: { ...pastDue, work_action_archived_at: 'now', work_action_missed_reason: REASON },
        error: null,
      },
    ]);
    mocks.server = overdue.client;
    const archived = await patch({
      reflectionId: REFLECTION_ID,
      area: 'work',
      action: 'archive',
      reason: `  ${REASON} `,
    });
    vi.unstubAllEnvs();

    expect(archived.status).toBe(200);
    const [update] = calledWith(overdue.calls, 'update');
    expect(update?.[0]).toMatchObject({ work_action_missed_reason: REASON });
    expect(mocks.logActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'archive_five_percent_commitment',
        metadata: { area: 'work', monthKey: '2025-01' },
      })
    );
  });

  it('restores an archived commitment by clearing the archive fields', async () => {
    const archivedRow = {
      ...row,
      month_key: '2025-01',
      family_action_archived_at: '2025-03-01T00:00:00Z',
      family_action_missed_reason: REASON,
    };
    const server = fakeSupabase([
      roleResult('employee'),
      { data: archivedRow, error: null },
      { data: row, error: null },
    ]);
    mocks.server = server.client;

    const response = await patch({
      reflectionId: REFLECTION_ID,
      area: 'family',
      action: 'restore',
    });

    expect(response.status).toBe(200);
    expect(calledWith(server.calls, 'update')).toEqual([
      [{ family_action_archived_at: null, family_action_missed_reason: null }],
    ]);
  });
});

describe('GET /api/performance/five-percent-reflections/commitments/report', () => {
  const request = () =>
    reportRoute.GET(
      new NextRequest(
        'http://localhost/api/performance/five-percent-reflections/commitments/report?monthKey=2026-11'
      ),
      segment
    );

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enforceRateLimit.mockResolvedValue(null);
  });

  it('forbids non-admins', async () => {
    mocks.server = fakeSupabase([roleResult('employee')]).client;
    mocks.admin = fakeSupabase([]).client;

    const response = await request();

    expect(response.status).toBe(403);
    expect(mocks.enforceRateLimit).not.toHaveBeenCalled();
  });

  it('returns a PDF for admins', async () => {
    mocks.server = fakeSupabase([
      roleResult('admin'),
      { data: [{ ...row, full_name: 'Ana Cruz', department_role: 'Marketing' }], error: null },
    ]).client;
    mocks.admin = fakeSupabase([
      {
        data: [
          {
            user_id: 'user-1',
            employee_id: null,
            full_name: 'Ana Cruz',
            department_name: 'Marketing',
            position: null,
            avatar_url: null,
            role: 'employee',
          },
          {
            user_id: 'user-2',
            employee_id: null,
            full_name: 'Ben Uy',
            department_name: 'Operations',
            position: null,
            avatar_url: null,
            role: 'employee',
          },
        ],
        error: null,
      },
    ]).client;

    const response = await request();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/pdf');
    expect(response.headers.get('Content-Disposition')).toContain(
      '5-percent-commitments-2026-11.pdf'
    );
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.subarray(0, 4).toString()).toBe('%PDF');
    expect(mocks.logActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'export_five_percent_commitment_report' })
    );
  });

  it('validates the month', async () => {
    mocks.server = fakeSupabase([roleResult('admin')]).client;
    mocks.admin = fakeSupabase([]).client;

    const response = await reportRoute.GET(
      new NextRequest(
        'http://localhost/api/performance/five-percent-reflections/commitments/report?monthKey=Nov'
      ),
      segment
    );

    expect(response.status).toBe(400);
  });
});
