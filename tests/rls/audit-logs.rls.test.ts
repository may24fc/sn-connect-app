import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';

const service = serviceClient();
const marker = `rls_test_${randomUUID()}`;
let employee: Awaited<ReturnType<typeof signInAs>>;
let admin: Awaited<ReturnType<typeof signInAs>>;

function row(overrides: Record<string, unknown> = {}) {
  return {
    table_name: 'rls_test',
    record_id: randomUUID(),
    operation: 'INSERT',
    action: marker,
    ...overrides,
  };
}

async function markerRows(tag: string) {
  const { data, error } = await service
    .from('audit_logs')
    .select('action,performed_by,metadata')
    .eq('action', tag);
  expect(error).toBeNull();
  return data ?? [];
}

beforeAll(async () => {
  employee = await signInAs('employee');
  admin = await signInAs('admin');
});

afterAll(async () => {
  const { error } = await service.from('audit_logs').delete().like('action', `${marker}%`);
  expect(error).toBeNull();
});

function expectPrivilegeError(error: { code?: string; message?: string } | null) {
  expect(error?.code).toBe('42501');
  expect(error?.message).toContain('permission denied');
}

describe('audit_logs insert policy', () => {
  it('lets an employee insert a row attributed to themselves', async () => {
    const tag = `${marker}_self`;
    const { error } = await employee.client
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: employee.userId }));
    expect(error).toBeNull();

    const rows = await markerRows(tag);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.performed_by).toBe(employee.userId);
  });

  it('accepts a self-attributed row with performed_at about 2 minutes in the past', async () => {
    const tag = `${marker}_recent`;
    const recent = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const { error } = await employee.client
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: employee.userId, performed_at: recent }));
    expect(error).toBeNull();
    expect(await markerRows(tag)).toHaveLength(1);
  });

  it('rejects a forged performed_by', async () => {
    const tag = `${marker}_forged`;
    const { error } = await employee.client
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: admin.userId }));
    expect(error?.code).toBe('42501');
    expect(await markerRows(tag)).toHaveLength(0);
  });

  it('rejects an omitted performed_by', async () => {
    const tag = `${marker}_omitted`;
    const { error } = await employee.client.from('audit_logs').insert(row({ action: tag }));
    expect(error?.code).toBe('42501');
    expect(await markerRows(tag)).toHaveLength(0);
  });

  it('rejects a null performed_by', async () => {
    const tag = `${marker}_null`;
    const { error } = await employee.client
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: null }));
    expect(error?.code).toBe('42501');
    expect(await markerRows(tag)).toHaveLength(0);
  });

  it('rejects a backdated performed_at', async () => {
    const tag = `${marker}_backdated`;
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { error } = await employee.client
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: employee.userId, performed_at: yesterday }));
    expect(error?.code).toBe('42501');
    expect(await markerRows(tag)).toHaveLength(0);
  });

  it('rejects a future-dated performed_at', async () => {
    const tag = `${marker}_future`;
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const { error } = await employee.client
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: employee.userId, performed_at: tomorrow }));
    expect(error?.code).toBe('42501');
    expect(await markerRows(tag)).toHaveLength(0);
  });

  it('rejects an anonymous insert', async () => {
    const tag = `${marker}_anon`;
    const { error } = await anonClient()
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: employee.userId }));
    expectPrivilegeError(error);
    expect(await markerRows(tag)).toHaveLength(0);
  });
});

describe('audit_logs is append-only for authenticated users', () => {
  const tag = `${marker}_immutable`;

  beforeAll(async () => {
    const { error } = await service
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: employee.userId, metadata: { v: 1 } }));
    expect(error).toBeNull();
  });

  it('does not let an authenticated user update a row', async () => {
    const { error } = await employee.client
      .from('audit_logs')
      .update({ metadata: { v: 2 } })
      .eq('action', tag);
    expectPrivilegeError(error);
    const rows = await markerRows(tag);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metadata).toEqual({ v: 1 });
  });

  it('does not let an authenticated user delete a row', async () => {
    const asEmployee = await employee.client.from('audit_logs').delete().eq('action', tag);
    expectPrivilegeError(asEmployee.error);
    const asAdmin = await admin.client.from('audit_logs').delete().eq('action', tag);
    expectPrivilegeError(asAdmin.error);
    expect(await markerRows(tag)).toHaveLength(1);
  });
});

describe('audit_logs service-role path', () => {
  it('still accepts a service-role insert with a null performed_by', async () => {
    const tag = `${marker}_service`;
    const { error } = await service
      .from('audit_logs')
      .insert(row({ action: tag, performed_by: null }));
    expect(error).toBeNull();

    const rows = await markerRows(tag);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.performed_by).toBeNull();
  });
});
