import { randomUUID } from 'node:crypto';
import { serviceClient } from '../../tests/rls/local-supabase';
import { expect, test } from '../fixtures';

const service = serviceClient();
const internshipId = randomUUID();
let logId: string | null = null;
const today = new Date().toISOString().slice(0, 10);
const initialEntry = {
  id: randomUUID(),
  projectFocus: 'EOD integration check',
  challenge: 'Waiting on a review',
  actionTaken: 'Saved an initial report',
  outcome: 'Draft ready',
};
const correctedEntry = {
  ...initialEntry,
  actionTaken: 'Corrected the submitted report',
  outcome: 'Correction visible to admin',
};

test.describe('Associate EOD autosave real-stack behavior', { tag: '@real-stack' }, () => {
  test.beforeAll(async () => {
    const { data: associate, error: associateError } = await service
      .from('users')
      .select('id')
      .eq('role', 'associate')
      .is('deleted_at', null)
      .single();
    expect(associateError).toBeNull();

    const { data: employee, error: employeeError } = await service
      .from('employees')
      .select('id')
      .eq('user_id', associate!.id)
      .is('deleted_at', null)
      .single();
    expect(employeeError).toBeNull();

    const { error } = await service.from('internships').insert({
      id: internshipId,
      employee_id: employee!.id,
      start_date: today,
      end_date: today,
      required_hours: 100,
      completed_hours: 0,
      status: 'active',
      department: 'E2E',
      school: 'E2E School',
      program: 'EOD autosave integration',
    });
    expect(error).toBeNull();
  });

  test.afterAll(async () => {
    await service.from('internships').delete().eq('id', internshipId);
    await service
      .from('audit_logs')
      .delete()
      .in('record_id', [internshipId, ...(logId ? [logId] : [])]);
  });

  test('keeps submitted corrections on the same row and exposes them to admins', async ({
    page,
    loginAs,
  }) => {
    await loginAs('associate');
    const createResponse = await page.request.post(`/api/internships/${internshipId}/logs`, {
      data: {
        logDate: today,
        hoursWorked: 4,
        projectEntries: [initialEntry],
        blockers: ['Waiting on a review'],
        nextSteps: ['Review the correction'],
        status: 'draft',
      },
    });
    expect(createResponse.status()).toBe(201);
    const created = await createResponse.json();
    logId = created.data.id;

    const submitResponse = await page.request.patch(`/api/internships/${internshipId}/logs`, {
      data: { logId, status: 'submitted' },
    });
    expect(submitResponse.status()).toBe(200);

    await loginAs('admin');
    const approvalResponse = await page.request.patch(`/api/internships/${internshipId}/logs`, {
      data: { logId, isApproved: true },
    });
    expect(approvalResponse.status()).toBe(200);

    await loginAs('associate');
    const correctionResponse = await page.request.patch(`/api/internships/${internshipId}/logs`, {
      data: {
        logId,
        hoursWorked: 5,
        projectEntries: [correctedEntry],
        blockers: ['Waiting on a review'],
        nextSteps: ['Review the correction'],
        status: 'submitted',
      },
    });
    expect(correctionResponse.status()).toBe(200);

    await loginAs('admin');
    const adminLogsResponse = await page.request.get(`/api/internships/${internshipId}/logs`);
    expect(adminLogsResponse.status()).toBe(200);
    const adminLogs = await adminLogsResponse.json();
    expect(adminLogs.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: logId,
          status: 'submitted',
          is_approved: false,
          hours_worked: 5,
          project_entries: [expect.objectContaining(correctedEntry)],
        }),
      ])
    );

    const { data: internship } = await service
      .from('internships')
      .select('completed_hours')
      .eq('id', internshipId)
      .single();
    expect(Number(internship?.completed_hours)).toBe(5);
  });
});
