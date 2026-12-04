import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anonClient, serviceClient, signInAs } from './local-supabase';

const service = serviceClient();
const fileId = `rls-bsb-${randomUUID()}`;
let employee: Awaited<ReturnType<typeof signInAs>>;
let admin: Awaited<ReturnType<typeof signInAs>>;

beforeAll(async () => {
  employee = await signInAs('employee');
  admin = await signInAs('admin');
  const { error } = await service.from('bsb_intake_failures').insert({
    drive_file_id: fileId,
    folder_root_id: 'local-test-folder',
    error_code: 'unsupported_content',
  });
  expect(error).toBeNull();
});

afterAll(async () => {
  await service.from('bsb_intake_failures').delete().eq('drive_file_id', fileId);
});

describe('BSB intake failure privacy', () => {
  it('denies direct reads to anonymous users, employees, and admins', async () => {
    for (const client of [anonClient(), employee.client, admin.client]) {
      const { data, error } = await client.from('bsb_intake_failures')
        .select('drive_file_id,error_code').eq('drive_file_id', fileId);
      expect(data ?? []).toEqual([]);
      expect(error).not.toBeNull();
    }
  });

  it('denies direct writes by a signed-in admin', async () => {
    const { error } = await admin.client.from('bsb_intake_failures').insert({
      drive_file_id: `rls-bsb-${randomUUID()}`,
      folder_root_id: 'local-test-folder',
      error_code: 'intake_error',
    });
    expect(error).not.toBeNull();
  });
});
