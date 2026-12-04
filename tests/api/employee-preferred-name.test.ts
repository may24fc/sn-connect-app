import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
  createSupabaseAdminClient: vi.fn(),
}));
vi.mock('@/lib/audit', () => ({ logActivity: vi.fn() }));

import { PATCH } from '../../apps/web/src/app/api/employees/[id]/route';
import {
  createSupabaseAdminClient,
  createSupabaseServerClient,
} from '../../apps/web/src/lib/supabase/server';

const EMPLOYEE_ID = '33333333-3333-4333-8333-333333333333';
const OWNER_USER_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_USER_ID = '55555555-5555-4555-8555-555555555555';

function setup(viewer: { id: string; role: string }) {
  const serverQuery = {
    select: vi.fn(() => serverQuery),
    eq: vi.fn(() => serverQuery),
    is: vi.fn(() => serverQuery),
    single: vi.fn(async () => ({ data: { role: viewer.role }, error: null })),
  };
  vi.mocked(createSupabaseServerClient).mockResolvedValue({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: viewer.id } }, error: null })) },
    from: vi.fn(() => serverQuery),
  } as never);

  const update = vi.fn();
  const updateUserById = vi.fn(async () => ({ error: null }));
  const adminQuery = {
    select: vi.fn(() => adminQuery),
    eq: vi.fn(() => adminQuery),
    is: vi.fn(() => adminQuery),
    update: vi.fn((values: Record<string, unknown>) => {
      update(values);
      return adminQuery;
    }),
    maybeSingle: vi.fn(async () => ({ data: { user_id: OWNER_USER_ID }, error: null })),
    single: vi.fn(async () => ({
      data: {
        id: EMPLOYEE_ID,
        user_id: OWNER_USER_ID,
        first_name: 'Lolita',
        last_name: 'Santos',
        preferred_name: 'LJ',
      },
      error: null,
    })),
  };
  vi.mocked(createSupabaseAdminClient).mockReturnValue({
    from: vi.fn(() => adminQuery),
    auth: { admin: { updateUserById } },
  } as never);

  return { update, updateUserById };
}

function patch(body: Record<string, unknown>) {
  return PATCH(
    new NextRequest(`http://localhost/api/employees/${EMPLOYEE_ID}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: EMPLOYEE_ID }) }
  );
}

describe('PATCH /api/employees/[id] preferred name', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lets an employee set their own preferred name and syncs the shell name', async () => {
    const { update, updateUserById } = setup({ id: OWNER_USER_ID, role: 'employee' });

    const response = await patch({ preferred_name: '  LJ  ' });

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({ preferred_name: 'LJ' });
    expect(updateUserById).toHaveBeenCalledWith(OWNER_USER_ID, {
      user_metadata: { preferred_full_name: 'LJ Santos' },
    });
  });

  it("does not let an employee change someone else's preferred name", async () => {
    const { update } = setup({ id: OTHER_USER_ID, role: 'employee' });

    const response = await patch({ preferred_name: 'Boss' });

    expect(response.status).toBe(404);
    expect(update).not.toHaveBeenCalled();
  });

  it('still requires admin rights for legal name changes', async () => {
    const { update } = setup({ id: OWNER_USER_ID, role: 'employee' });

    const response = await patch({ preferred_name: 'LJ', first_name: 'Lj' });

    expect(response.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("lets an admin set anyone's preferred name and clears it with an empty string", async () => {
    const { update } = setup({ id: OTHER_USER_ID, role: 'admin' });

    const response = await patch({ preferred_name: '' });

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({ preferred_name: null });
  });
});
