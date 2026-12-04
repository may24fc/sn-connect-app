import { POST as createDepartment } from '@/app/api/departments/route';
import { POST as createDivision } from '@/app/api/divisions/route';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ insert: vi.fn() }));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'actor' } }, error: null }) },
    from: (table: string) => {
      const builder = {
        select: vi.fn(() => builder),
        eq: vi.fn(() => builder),
        is: vi.fn(() => builder),
        insert: vi.fn((input: unknown) => {
          state.insert(table, input);
          return builder;
        }),
        single: async () =>
          table === 'users'
            ? { data: { role: 'admin' }, error: null }
            : { data: { id: 'created' }, error: null },
      };
      return builder;
    },
  })),
}));

const routes = [
  { name: 'departments', post: createDepartment, missingName: 'Department name is required' },
  { name: 'divisions', post: createDivision, missingName: 'Division name is required' },
];

function request(name: string, body: unknown) {
  return new NextRequest(`http://localhost/api/${name}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

describe.each(routes)('POST /api/$name', ({ name, post, missingName }) => {
  beforeEach(() => state.insert.mockReset());

  it('rejects server-owned fields instead of inserting them', async () => {
    const response = await post(
      request(name, {
        name: 'Ops',
        id: 'attacker-id',
        created_by: 'someone-else',
        deleted_at: null,
      })
    );

    expect(response.status).toBe(400);
    expect(state.insert).not.toHaveBeenCalled();
  });

  it('rejects a blank name with the field message', async () => {
    const response = await post(request(name, { name: '   ' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: missingName });
  });

  it('inserts only the validated fields and the acting user', async () => {
    const response = await post(request(name, { name: '  Operations  ' }));

    expect(response.status).toBe(201);
    expect(state.insert).toHaveBeenCalledWith(name, { name: 'Operations', created_by: 'actor' });
  });
});
