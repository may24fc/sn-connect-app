import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
}));
vi.mock('@/lib/auth/active-role', () => ({
  getActiveUserRole: vi.fn(async () => 'admin'),
}));
vi.mock('@/lib/api/rate-limit', () => ({
  RATE_LIMITS: { exports: { bucket: 'exports' } },
  enforceRateLimit: vi.fn(async () => null),
}));

import { GET } from '../../apps/web/src/app/api/directory/export/route';
import { createSupabaseServerClient } from '../../apps/web/src/lib/supabase/server';

type QueryResult = { data: unknown; error: unknown };

/** A resolved query promise carrying the builder methods the route chains (each returns itself). */
function createThenableQuery(result: QueryResult) {
  const methods = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    neq: vi.fn(() => query),
    in: vi.fn(() => query),
    order: vi.fn(() => query),
  };
  const query: Promise<QueryResult> & typeof methods = Object.assign(
    Promise.resolve(result),
    methods
  );
  return query;
}

const exportRow = {
  full_name: 'Sample Person',
  role: 'employee',
  department_name: 'Operations',
  division_name: null,
  position: 'Analyst',
  status: 'active',
  employment_type: 'regular',
  start_date: '2026-01-05',
  email: 'sample.person@example.com',
};

describe('GET /api/directory/export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads contact numbers from employees instead of the directory view', async () => {
    const directory = createThenableQuery({
      data: [
        { ...exportRow, employee_id: 'employee-1' },
        { ...exportRow, full_name: 'No Record', employee_id: null },
      ],
      error: null,
    });
    const employees = createThenableQuery({
      data: [
        {
          id: 'employee-1',
          phone: '0917 000 0001',
          date_terminated: null,
          termination_reason: null,
        },
      ],
      error: null,
    });
    vi.mocked(createSupabaseServerClient).mockResolvedValue({
      auth: {
        getUser: vi.fn(async () => ({ data: { user: { id: 'viewer-admin' } }, error: null })),
      },
      from: vi.fn((table: string) => (table === 'employees' ? employees : directory)),
    } as never);

    const response = await GET(
      new NextRequest('http://localhost/api/directory/export?format=json')
    );
    const body = (await response.json()) as { data: Array<Record<string, unknown>> };

    expect(response.status).toBe(200);
    const directorySelect = String((directory.select.mock.calls[0] as Array<unknown>)[0]);
    expect(directorySelect).not.toContain('contact_number');
    expect(employees.in).toHaveBeenCalledWith('id', ['employee-1']);
    expect(body.data).toEqual([
      { ...exportRow, contact_number: '0917 000 0001' },
      { ...exportRow, full_name: 'No Record', contact_number: null },
    ]);
  });

  it('keeps the contact number column in CSV exports', async () => {
    vi.mocked(createSupabaseServerClient).mockResolvedValue({
      auth: {
        getUser: vi.fn(async () => ({ data: { user: { id: 'viewer-admin' } }, error: null })),
      },
      from: vi.fn((table: string) =>
        table === 'employees'
          ? createThenableQuery({
              data: [
                {
                  id: 'employee-1',
                  phone: '0917 000 0001',
                  date_terminated: null,
                  termination_reason: null,
                },
              ],
              error: null,
            })
          : createThenableQuery({
              data: [{ ...exportRow, employee_id: 'employee-1' }],
              error: null,
            })
      ),
    } as never);

    const response = await GET(new NextRequest('http://localhost/api/directory/export?format=csv'));
    const csv = await response.text();

    expect(response.status).toBe(200);
    expect(csv.split('\n')[0]).toContain('Contact Number');
    expect(csv).toContain('0917 000 0001');
  });
});
