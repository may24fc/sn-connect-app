import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { anonClient, serviceClient, signInAs } from './local-supabase';

const service = serviceClient();
const fileId = `rls-bsb-${randomUUID()}`;
const approvedFileId = `rls-bsb-approved-${randomUUID()}`;
let approvedSourceId = '';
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
  if (approvedSourceId) {
    await service.from('audit_logs').delete().eq('record_id', approvedSourceId);
    await service.from('bsb_okf_sources').delete().eq('id', approvedSourceId);
  }
});

describe('BSB intake failure privacy', () => {
  it('denies direct reads to anonymous users, employees, and admins', async () => {
    for (const client of [anonClient(), employee.client, admin.client]) {
      const { data, error } = await client
        .from('bsb_intake_failures')
        .select('drive_file_id,error_code')
        .eq('drive_file_id', fileId);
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

describe('BSB automatic approval publication', () => {
  it('accepts a service-approved source without inventing a human reviewer and audits metadata only', async () => {
    const at = new Date().toISOString();
    const { data, error } = await service
      .from('bsb_okf_sources')
      .insert({
        drive_file_id: approvedFileId,
        title: 'Local automatic approval fixture',
        source_modified_at: at,
        source_owner_email: 'owner@example.com',
        classification: 'Imported Google Doc',
        retention_rule: 'never',
        processor: 'openai',
        acl_checked_at: at,
        decided_at: at,
        decision: 'approved',
        approval_origin: 'auto',
        import_source: 'auto',
        imported_by: null,
        reviewer_id: null,
        okf: parseOkfV02(
          'This local fixture confirms automatic approval without a human reviewer.'
        ),
      })
      .select('id')
      .single();
    expect(error).toBeNull();
    approvedSourceId = data!.id as string;

    const audit = await service
      .from('audit_logs')
      .select('action,metadata,new_values,performed_by')
      .eq('record_id', approvedSourceId)
      .eq('action', 'bsb_source_auto_approved')
      .single();
    expect(audit.error).toBeNull();
    expect(audit.data?.metadata).toEqual({ import_source: 'auto' });
    expect(audit.data?.new_values).toBeNull();
    expect(audit.data?.performed_by).toBeNull();

    for (const client of [anonClient(), employee.client, admin.client]) {
      const read = await client.from('bsb_okf_sources').select('id,okf').eq('id', approvedSourceId);
      expect(read.data ?? []).toEqual([]);
    }
  });

  it('still rejects an approval with no reviewer under the manual policy', async () => {
    const at = new Date().toISOString();
    const { error } = await service.from('bsb_okf_sources').insert({
      drive_file_id: `rls-bsb-manual-${randomUUID()}`,
      title: 'Invalid manual approval fixture',
      source_modified_at: at,
      source_owner_email: 'owner@example.com',
      classification: 'Imported Google Doc',
      retention_rule: 'never',
      processor: 'openai',
      acl_checked_at: at,
      decided_at: at,
      decision: 'approved',
      approval_origin: 'manual',
      import_source: 'auto',
      imported_by: null,
      reviewer_id: null,
      okf: parseOkfV02('This local fixture must fail the manual reviewer requirement.'),
    });
    expect(error).not.toBeNull();
  });
});
