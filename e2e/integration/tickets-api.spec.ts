import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { loadLocalSupabaseEnv } from '../../scripts/e2e/local-supabase-env.mjs';
import { E2E_ACCOUNTS, expect, test } from '../fixtures';

/**
 * Real-stack checks for `/api/tickets`, the first route on the shared `withRoute` wrapper
 * (`apps/web/src/lib/api/route.ts`). Read-only apart from rejected writes and one fixture
 * ticket inserted and removed with the local service-role client; no API stubs.
 */
const local = loadLocalSupabaseEnv();
const service: SupabaseClient = createClient(local.url, local.serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

test.describe('tickets API on withRoute', { tag: '@real-stack' }, () => {
  test.use({ allowedConsoleErrors: [/hydrated but some attributes[\s\S]*Current workspace/] });

  let fixtureTicketId: string | null = null;

  test.beforeAll(async () => {
    const { data: users, error: userError } = await service.auth.admin.listUsers({ perPage: 1000 });
    if (userError) throw userError;
    const submitter = users.users.find((user) => user.email === E2E_ACCOUNTS.employee);
    if (!submitter) throw new Error('Seeded employee account not found; run `pnpm e2e:seed`');
    const { data, error } = await service
      .from('tickets')
      .insert({
        title: 'E2E withRoute fixture',
        description: 'Created by e2e/integration/tickets-api.spec.ts and removed afterwards.',
        team: 'hr',
        category: 'payroll_benefits',
        priority: 'low',
        status: 'new',
        submitted_by: submitter.id,
        created_by: submitter.id,
      })
      .select('id')
      .single();
    if (error) throw error;
    fixtureTicketId = data.id as string;
  });

  test.afterAll(async () => {
    if (!fixtureTicketId) return;
    await service.from('ticket_attachments').delete().eq('ticket_id', fixtureTicketId);
    await service.from('ticket_comments').delete().eq('ticket_id', fixtureTicketId);
    await service.from('tickets').delete().eq('id', fixtureTicketId);
  });

  test('ticket detail, replies, and attachments for the submitter', async ({ page, loginAs }) => {
    await loginAs('employee');
    const ticketPath = `/api/tickets/${fixtureTicketId}`;

    const detail = await page.request.get(ticketPath);
    expect(detail.status()).toBe(200);
    expect((await detail.json()).data).toMatchObject({
      id: fixtureTicketId,
      submitted_by_name: expect.any(String),
    });
    expect((await detail.json()).data).not.toHaveProperty('share_resolution_in_telegram');

    const badId = await page.request.get('/api/tickets/not-a-uuid');
    expect(badId.status()).toBe(404);
    expect(await badId.json()).toEqual({ error: 'Ticket not found' });

    const reply = await page.request.post(`${ticketPath}/comments`, {
      data: { content: 'E2E reply' },
    });
    expect(reply.status()).toBe(201);
    expect((await reply.json()).data).toMatchObject({
      content: 'E2E reply',
      user_name: expect.any(String),
    });
    const replies = await page.request.get(`${ticketPath}/comments`);
    expect((await replies.json()).data).toEqual(
      expect.arrayContaining([expect.objectContaining({ content: 'E2E reply' })])
    );
    const emptyReply = await page.request.post(`${ticketPath}/comments`, {
      headers: { 'Content-Type': 'application/json' },
      data: '{"content":',
    });
    expect(emptyReply.status()).toBe(400);

    // The submitter can read but not work their own ticket.
    const patch = await page.request.patch(ticketPath, { data: { status: 'in_progress' } });
    expect(patch.status()).toBe(403);

    const { data: attachment, error } = await service
      .from('ticket_attachments')
      .insert({
        ticket_id: fixtureTicketId,
        uploaded_by: (
          await service.from('tickets').select('submitted_by').eq('id', fixtureTicketId).single()
        ).data?.submitted_by,
        file_name: 'missing.pdf',
        file_path: `${fixtureTicketId}/missing.pdf`,
        file_size: 1,
        mime_type: 'application/pdf',
      })
      .select('id')
      .single();
    if (error) throw error;
    const attachments = await page.request.get(`${ticketPath}/attachments`);
    expect(attachments.status()).toBe(200);
    const [listed] = (await attachments.json()).data as Array<Record<string, unknown>>;
    expect(listed).toMatchObject({ id: attachment.id, view_url: expect.any(String) });
    expect(listed).not.toHaveProperty('file_path');

    const open = await page.request.get(`${ticketPath}/attachments/${attachment.id}`, {
      maxRedirects: 0,
    });
    // No Storage object exists for the fixture row, so signing fails cleanly.
    expect(open.status()).toBe(502);
    const badAttachment = await page.request.get(`${ticketPath}/attachments/not-a-uuid`);
    expect(badAttachment.status()).toBe(404);
    expect(await badAttachment.json()).toEqual({ error: 'Attachment not found' });

    const assignees = await page.request.get('/api/tickets/assignees');
    expect(assignees.status()).toBe(403);
  });

  test('super admin can reclassify the ticket and list assignees', async ({ page, loginAs }) => {
    await loginAs('super_admin');

    const patch = await page.request.patch(`/api/tickets/${fixtureTicketId}`, {
      data: { priority: 'medium' },
    });
    expect(patch.status()).toBe(200);
    expect((await patch.json()).data).toMatchObject({ id: fixtureTicketId, priority: 'medium' });

    const assignees = await page.request.get('/api/tickets/assignees');
    expect(assignees.status()).toBe(200);
    expect((await assignees.json()).data).toEqual(expect.any(Array));
  });

  test('employee list, validation, and scope checks', async ({ page, loginAs }) => {
    await loginAs('employee');

    const list = await page.request.get('/api/tickets?page=1&pageSize=5', {
      headers: { 'x-request-id': 'e2e_tickets_list' },
    });
    expect(list.status()).toBe(200);
    expect(list.headers()['x-request-id']).toBe('e2e_tickets_list');
    expect(list.headers()['server-timing']).toMatch(/route;dur=/);
    const body = await list.json();
    expect(body).toMatchObject({
      data: expect.any(Array),
      pagination: { page: 1, pageSize: 5 },
      stats: expect.objectContaining({ total: expect.any(Number) }),
    });

    const badFilter = await page.request.get('/api/tickets?status=not-a-status');
    expect(badFilter.status()).toBe(400);
    expect((await badFilter.json()).error).toBe('Invalid query parameters');

    const emptyFilter = await page.request.get('/api/tickets?team=&status=');
    expect(emptyFilter.status()).toBe(200);

    const triage = await page.request.get('/api/tickets?scope=triage');
    expect(triage.status()).toBe(403);
    expect(await triage.json()).toEqual({ error: 'Forbidden' });

    const malformed = await page.request.post('/api/tickets', {
      headers: { 'Content-Type': 'application/json' },
      data: '{"title": "unterminated',
    });
    expect(malformed.status()).toBe(400);
    expect((await malformed.json()).error).toBe('Invalid request body');
  });

  test('super admin triage list returns only the documented columns', async ({ page, loginAs }) => {
    await loginAs('super_admin');

    const response = await page.request.get('/api/tickets?pageSize=20');
    expect(response.status()).toBe(200);
    expect(response.headers()['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const { data } = (await response.json()) as { data: Array<Record<string, unknown>> };
    const fixture = data.find((ticket) => ticket.id === fixtureTicketId);
    expect(fixture, 'fixture ticket should be in the triage list').toBeDefined();
    expect(Object.keys(fixture ?? {}).sort()).toEqual(
      [
        'id',
        'title',
        'description',
        'team',
        'category',
        'feature_area',
        'priority',
        'status',
        'steps_to_reproduce',
        'expected_behavior',
        'has_attachments',
        'submitted_by',
        'assigned_to',
        'assigned_by',
        'triaged_by',
        'triaged_at',
        'resolution_summary',
        'resolved_at',
        'created_at',
        'updated_at',
        'created_by',
        'deleted_at',
        'submitted_by_name',
        'submitted_by_avatar_url',
        'assigned_to_name',
        'assigned_to_avatar_url',
        'assigned_by_name',
      ].sort()
    );
  });
});
