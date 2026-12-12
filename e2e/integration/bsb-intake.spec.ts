import { randomUUID } from 'node:crypto';
import { parseOkfV02 } from '../../apps/web/src/lib/bsb/okf';
import { serviceClient } from '../../tests/rls/local-supabase';
import { expect, test } from '../fixtures';

const service = serviceClient();
const fileId = `integration-bsb-${randomUUID()}`;
const sourceText = 'The local BSB integration fixture records an approved source review decision.';
let sourceId: string;

test.describe('BSB intake and source authorization', { tag: '@real-stack' }, () => {
  test.beforeAll(async () => {
    const { data, error } = await service
      .from('bsb_okf_sources')
      .insert({
        drive_file_id: fileId,
        title: 'Local BSB integration fixture',
        source_modified_at: new Date().toISOString(),
        source_owner_email: 'owner@example.com',
        classification: 'Imported Google Doc',
        retention_rule: 'never',
        processor: 'openai',
        acl_checked_at: new Date().toISOString(),
        decided_at: new Date().toISOString(),
        decision: 'approved',
        approval_origin: 'auto',
        okf: parseOkfV02(sourceText),
        import_source: 'auto',
        imported_by: null,
      })
      .select('id')
      .single();
    expect(error).toBeNull();
    sourceId = data!.id;
    const { error: failureError } = await service.from('bsb_intake_failures').insert({
      drive_file_id: fileId,
      folder_root_id: 'local-test-folder',
      error_code: 'unsupported_content',
    });
    expect(failureError).toBeNull();
  });

  test.afterAll(async () => {
    await service.from('bsb_intake_failures').delete().eq('drive_file_id', fileId);
    if (sourceId) await service.from('audit_logs').delete().eq('record_id', sourceId);
    await service.from('bsb_okf_sources').delete().eq('drive_file_id', fileId);
  });

  test('denies anonymous and employee access to BSB sources and chat', async ({
    request,
    page,
    loginAs,
  }) => {
    expect((await request.get('/api/bsb/sources')).status()).toBe(403);
    expect((await request.get('/api/cron/bsb-intake')).status()).toBe(401);
    expect(
      (
        await request.post('/api/ai/unified-chat', { data: { message: 'What was decided?' } })
      ).status()
    ).toBe(401);
    await loginAs('employee');
    expect((await page.request.get('/api/bsb/sources')).status()).toBe(403);
    // The unified chat is the only chat route (PR6): an employee is stopped at the role gate
    // before any retrieval, and the refusal says nothing about meeting notes.
    const chat = await page.request.post('/api/ai/unified-chat', {
      data: { message: 'What was decided in the BSB meeting?' },
    });
    expect(chat.status()).toBe(403);
    expect(await chat.text()).not.toMatch(/bsb|meeting note|approved note/i);
  });

  test('returns approved metadata and intake status to a super-admin without source text', async ({
    page,
    loginAs,
  }) => {
    await loginAs('super_admin');
    const response = await page.request.get('/api/bsb/sources');
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: sourceId,
          import_source: 'auto',
          approval_origin: 'auto',
          decision: 'approved',
        }),
      ])
    );
    expect(body.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ drive_file_id: fileId, error_code: 'unsupported_content' }),
      ])
    );
    expect(JSON.stringify(body)).not.toContain(sourceText);
  });
});
