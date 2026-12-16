import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
}));
vi.mock('@/lib/auth/active-role', () => ({
  getActiveUserRole: vi.fn(async () => 'admin'),
}));

import { GET } from '../../apps/web/src/app/api/directory/[userId]/route';
import { getActiveUserRole } from '../../apps/web/src/lib/auth/active-role';
import { createSupabaseServerClient } from '../../apps/web/src/lib/supabase/server';

type QueryResult = { data: unknown; error: unknown };

/** A resolved query promise carrying the builder methods the route chains (each returns itself). */
function createThenableQuery(result: QueryResult) {
  const methods = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    in: vi.fn(() => query),
    is: vi.fn(() => query),
    order: vi.fn(() => query),
    limit: vi.fn(() => query),
    maybeSingle: vi.fn(() => query),
  };
  const query: Promise<QueryResult> & typeof methods = Object.assign(
    Promise.resolve(result),
    methods
  );
  return query;
}

const USER_ID = '20000000-0000-4000-8000-000000000001';

const directoryRow = {
  user_id: USER_ID,
  employee_id: 'employee-1',
  full_name: 'Sample Person',
  email: 'sample.person@example.com',
  avatar_url: null,
  status: 'terminated',
  internship_id: null,
  internship_status: null,
  start_date: '2026-01-05',
};

const employeeRecord = {
  phone: '0917 000 0001',
  birthday: '1990-01-01',
  nationality: 'Filipino',
  education: null,
  address: '1 Sample Street',
  city: 'Sample City',
  province: 'Sample Province',
  postal_code: '1000',
  linkedin_profile_url: null,
  emergency_contact_name: 'Sample Contact',
  emergency_contact_number: '0917 000 0002',
  emergency_contact_relationship: 'Sibling',
  personal_email: null,
  payment_account_name: 'Sample Person',
  payment_account_number: 'fictional account marker',
  payment_email: null,
  payment_phone_number: null,
  payment_address: null,
  payment_city: null,
  payment_province: null,
  payment_zipcode: null,
  date_terminated: '2026-11-30',
  termination_reason: 'Contract ended',
};

function mockClient(tables: Record<string, ReturnType<typeof createThenableQuery>>) {
  const from = vi.fn((table: string) => {
    const query = tables[table];
    if (!query) throw new Error(`Unexpected table: ${table}`);
    return query;
  });
  vi.mocked(createSupabaseServerClient).mockResolvedValue({
    auth: {
      getUser: vi.fn(async () => ({ data: { user: { id: 'viewer-admin' } }, error: null })),
      admin: { getUserById: vi.fn(async () => ({ data: null, error: null })) },
    },
    from,
  } as never);
  return from;
}

function request() {
  return GET(new NextRequest(`http://localhost/api/directory/${USER_ID}`), {
    params: Promise.resolve({ userId: USER_ID }),
  });
}

describe('GET /api/directory/[userId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getActiveUserRole).mockResolvedValue('admin');
  });

  it('reads personal, payment and HR fields from employees rather than the directory view', async () => {
    const directory = createThenableQuery({ data: directoryRow, error: null });
    const employees = createThenableQuery({ data: employeeRecord, error: null });
    const internships = createThenableQuery({
      data: {
        id: 'internship-1',
        status: 'active',
        completed_hours: 120,
        required_hours: 480,
        school: 'Sample University',
        program: 'BS IT',
        start_date: null,
        end_date: null,
      },
      error: null,
    });
    const changes = createThenableQuery({ data: [{ employee_id: 'employee-1' }], error: null });
    mockClient({
      employee_directory: directory,
      employees,
      onboarding_profiles: createThenableQuery({ data: null, error: null }),
      internships,
      profile_change_requests: changes,
    });

    const response = await request();
    const body = (await response.json()) as { data: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(employees.select).toHaveBeenCalledWith(
      expect.stringContaining('payment_account_number')
    );
    expect(employees.eq).toHaveBeenCalledWith('id', 'employee-1');
    expect(body.data).toMatchObject({
      contact_number: '0917 000 0001',
      city: 'Sample City',
      province: 'Sample Province',
      postal_code: '1000',
      emergency_contact_name: 'Sample Contact',
      payment_account_number: 'fictional account marker',
      date_terminated: '2026-11-30',
      termination_reason: 'Contract ended',
      internship_id: 'internship-1',
      completed_hours: 120,
      school: 'Sample University',
    });
    expect(typeof body.data.pending_changes_count).toBe('number');
  });

  it('only returns the termination comment for terminated people', async () => {
    mockClient({
      employee_directory: createThenableQuery({
        data: { ...directoryRow, status: 'active' },
        error: null,
      }),
      employees: createThenableQuery({ data: employeeRecord, error: null }),
      onboarding_profiles: createThenableQuery({ data: null, error: null }),
      internships: createThenableQuery({ data: null, error: null }),
      profile_change_requests: createThenableQuery({ data: [], error: null }),
    });

    const body = (await (await request()).json()) as { data: Record<string, unknown> };

    expect(body.data.termination_reason).toBeNull();
  });

  it('fails closed when the employee record cannot be read', async () => {
    mockClient({
      employee_directory: createThenableQuery({ data: directoryRow, error: null }),
      employees: createThenableQuery({ data: null, error: { message: 'permission denied' } }),
    });

    const response = await request();

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Failed to fetch employee record' });
  });

  it('does not echo the database error message to the client', async () => {
    mockClient({
      employee_directory: createThenableQuery({
        data: null,
        error: { message: 'fictional detail marker', code: '42P01' },
      }),
    });

    const response = await request();

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Failed to fetch directory entry' });
  });

  it.each([
    [
      'an allowlisted code',
      Object.assign(new Error('fictional row marker'), { code: '42501' }),
      '42501',
    ],
    ['no code', new Error('fictional row marker'), 'unexpected'],
    [
      'a code outside the allowlist',
      Object.assign(new Error('fictional row marker'), { code: 'fictional row marker' }),
      'unexpected',
    ],
  ])('logs a fixed message with %s and never the raw error', async (_label, thrown, code) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(createSupabaseServerClient).mockResolvedValue({
      auth: {
        getUser: vi.fn(async () => ({ data: { user: { id: 'viewer-admin' } }, error: null })),
      },
      from: vi.fn(() => {
        throw thrown;
      }),
    } as never);

    const response = await request();

    expect(response.status).toBe(500);
    expect(errorLog).toHaveBeenCalledWith('[directory-detail] request failed', { code });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('fictional row marker');
    errorLog.mockRestore();
  });

  it('refuses non-admins before reading anything', async () => {
    vi.mocked(getActiveUserRole).mockResolvedValue('employee');
    const from = mockClient({});

    const response = await request();

    expect(response.status).toBe(403);
    expect(from).not.toHaveBeenCalled();
  });
});
