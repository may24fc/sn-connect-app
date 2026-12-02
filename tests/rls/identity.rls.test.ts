import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';

/**
 * Real RLS checks for identity tables. Each test signs in as a seeded sample account
 * and calls PostgREST directly, the same path any authenticated browser can use.
 */

const service = serviceClient();
let employee: Awaited<ReturnType<typeof signInAs>>;
let admin: Awaited<ReturnType<typeof signInAs>>;

async function readUserRow(userId: string) {
  const { data, error } = await service
    .from('users')
    .select('role, status, account_kind, deleted_at')
    .eq('id', userId)
    .single();
  if (error) throw error;
  return data;
}

beforeAll(async () => {
  employee = await signInAs('employee');
  admin = await signInAs('admin');
});

afterAll(async () => {
  // Restore identity columns in case a policy regression let a test write succeed.
  await service
    .from('users')
    .update({ role: 'employee', status: 'active', account_kind: 'workforce', deleted_at: null })
    .eq('id', employee.userId);
  await service.from('users').update({ status: 'active', deleted_at: null }).eq('id', admin.userId);
});

describe('public.users', () => {
  it('hides every row from anonymous clients', async () => {
    const { data } = await anonClient().from('users').select('id').limit(5);
    expect(data ?? []).toEqual([]);
  });

  it('lets an employee read only their own row', async () => {
    const { data, error } = await employee.client.from('users').select('id');
    expect(error).toBeNull();
    expect(data?.map((row) => row.id)).toEqual([employee.userId]);
  });

  it('lets an admin read other users', async () => {
    const { data, error } = await admin.client.from('users').select('id');
    expect(error).toBeNull();
    expect(data?.length ?? 0).toBeGreaterThan(1);
  });

  it('prevents an employee from changing another user', async () => {
    const before = await readUserRow(admin.userId);
    await employee.client.from('users').update({ status: 'inactive' }).eq('id', admin.userId);
    expect(await readUserRow(admin.userId)).toEqual(before);
  });

  it('prevents an employee from escalating their own role or account kind', async () => {
    try {
      await employee.client
        .from('users')
        .update({ role: 'super_admin', account_kind: 'service' })
        .eq('id', employee.userId);
      const after = await readUserRow(employee.userId);
      expect(after.role).toBe('employee');
      expect(after.account_kind).toBe('workforce');
    } finally {
      await service
        .from('users')
        .update({ role: 'employee', account_kind: 'workforce' })
        .eq('id', employee.userId);
    }
  });
});

describe('public.audit_logs', () => {
  it('hides audit history from employees', async () => {
    const { data } = await employee.client.from('audit_logs').select('id').limit(5);
    expect(data ?? []).toEqual([]);
  });

  it('lets admins read audit history', async () => {
    const { error } = await admin.client.from('audit_logs').select('id').limit(1);
    expect(error).toBeNull();
  });
});
