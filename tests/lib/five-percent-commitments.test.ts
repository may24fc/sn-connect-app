import { describe, expect, it } from 'vitest';
import { buildCommitmentReminderMessage } from '../../apps/web/src/lib/performance/five-percent-commitment-reminders';
import { renderCommitmentReportPdf } from '../../apps/web/src/lib/performance/five-percent-commitment-report-pdf';
import {
  type MyCommitments,
  type ReminderCandidate,
  buildCommitmentReport,
  commitmentDeadline,
  commitmentDueDate,
  getCommitmentStatus,
  selectCommitmentReminderTargets,
  splitCommitments,
  toCommitmentItems,
} from '../../apps/web/src/lib/performance/five-percent-commitments';

// 2027-01-05 10:00 in Manila: November 2026 commitments (due Dec 31) are past due.
const NOW = new Date('2027-01-05T02:00:00.000Z');
const DONE_ON_TIME = '2026-12-20T02:00:00.000Z';
const DONE_LATE = '2027-01-02T02:00:00.000Z';

function reflection(
  overrides: Partial<ReminderCandidate> & Pick<ReminderCandidate, 'id' | 'user_id' | 'month_key'>
): ReminderCandidate {
  return {
    work_action: 'Ship the onboarding checklist',
    family_action: 'Sunday dinner with my parents',
    personal_action: 'Run 3 times a week',
    ...overrides,
  };
}

describe('commitment deadlines and status', () => {
  it('is due at the end of the month after the reflection month, Manila time', () => {
    expect(commitmentDueDate('2026-11')).toBe('2026-12-31');
    expect(commitmentDueDate('2026-12')).toBe('2027-01-31');
    expect(commitmentDeadline('2026-11').toISOString()).toBe('2026-12-31T16:00:00.000Z');
  });

  it('derives open, overdue, done, done late, and not done', () => {
    const none = { completedAt: null, archivedAt: null };
    expect(getCommitmentStatus('2026-11', none, new Date('2026-12-31T15:59:00Z'))).toBe('open');
    expect(getCommitmentStatus('2026-11', none, new Date('2026-12-31T16:00:00Z'))).toBe('overdue');
    expect(getCommitmentStatus('2026-11', { ...none, completedAt: DONE_ON_TIME }, NOW)).toBe(
      'done'
    );
    expect(getCommitmentStatus('2026-11', { ...none, completedAt: DONE_LATE }, NOW)).toBe(
      'done_late'
    );
    expect(getCommitmentStatus('2026-11', { ...none, archivedAt: DONE_LATE }, NOW)).toBe(
      'not_done'
    );
  });

  it('never marks reflections from before tracking started as overdue', () => {
    expect(getCommitmentStatus('2026-10', { completedAt: null, archivedAt: null }, NOW)).toBe(
      'open'
    );
  });
});

describe('splitCommitments', () => {
  it('keeps the latest reflection and anything overdue current; archives the rest', () => {
    const data: MyCommitments = {
      latestMonthKey: '2026-12',
      trackingStartMonth: '2026-11',
      items: [
        ...toCommitmentItems({
          id: 'dec',
          month_key: '2026-12',
          ...reflection({ id: 'dec', user_id: 'u', month_key: '2026-12' }),
        }),
        ...toCommitmentItems({
          id: 'nov',
          month_key: '2026-11',
          ...reflection({
            id: 'nov',
            user_id: 'u',
            month_key: '2026-11',
            work_action_completed_at: DONE_ON_TIME,
            family_action_archived_at: DONE_LATE,
            family_action_missed_reason: 'My parents were travelling all month.',
          }),
        }),
      ],
    };

    const { current, archive } = splitCommitments(data, NOW);

    expect(current.map((item) => `${item.monthKey}:${item.area}:${item.status}`)).toEqual([
      '2026-12:work:open',
      '2026-12:family:open',
      '2026-12:personal:open',
      '2026-11:personal:overdue',
    ]);
    expect(archive.map((item) => `${item.area}:${item.status}`)).toEqual([
      'work:done',
      'family:not_done',
    ]);
  });
});

describe('reminders', () => {
  it('counts open and overdue commitments across reflections, skipping resolved ones', () => {
    const targets = selectCommitmentReminderTargets(
      [
        reflection({
          id: 'nov',
          user_id: 'ana',
          month_key: '2026-11',
          work_action_completed_at: DONE_LATE,
          family_action_archived_at: DONE_LATE,
        }),
        reflection({ id: 'dec', user_id: 'ana', month_key: '2026-12' }),
        reflection({ id: 'oct', user_id: 'ben', month_key: '2026-10' }),
        reflection({ id: 'left', user_id: 'cy', month_key: '2026-12' }),
      ],
      new Set(['ana', 'ben']),
      NOW
    );

    expect(targets).toEqual([{ userId: 'ana', openCount: 3, overdueCount: 1 }]);
  });

  it('asks for a reason once something is overdue', () => {
    expect(buildCommitmentReminderMessage({ openCount: 3, overdueCount: 1 })).toBe(
      "1 commitment from your 5% Reflection is past due. Mark it done, or add a short reason why it didn't happen."
    );
    expect(buildCommitmentReminderMessage({ openCount: 2, overdueCount: 0 })).toContain(
      'You still have 2 open commitments'
    );
  });
});

describe('buildCommitmentReport', () => {
  const audience = [
    { userId: 'ana', fullName: 'Ana Cruz', departmentRole: 'Marketing' },
    { userId: 'ben', fullName: 'Ben Uy', departmentRole: 'Operations' },
  ];
  const report = buildCommitmentReport(
    '2026-11',
    [
      {
        ...reflection({
          id: 'r1',
          user_id: 'ana',
          month_key: '2026-11',
          work_action_completed_at: DONE_ON_TIME,
          family_action_completed_at: DONE_LATE,
          personal_action_archived_at: DONE_LATE,
          personal_action_missed_reason: 'Injured my knee in the first week.',
        }),
        full_name: 'Ana Cruz',
        department_role: 'Marketing',
      },
    ],
    audience,
    NOW
  );

  it('totals done, overdue, and not done, and leaves reasons out', () => {
    expect(report).toMatchObject({
      dueDate: '2026-12-31',
      submittedCount: 1,
      expectedCount: 2,
      commitmentsDone: 2,
      commitmentsTotal: 3,
      overdueCount: 0,
      notDoneCount: 1,
      pending: [{ name: 'Ben Uy', department: 'Operations' }],
    });
    expect(JSON.stringify(report)).not.toContain('knee');
  });

  it('renders a PDF, including long commitment text', async () => {
    const [first] = report.people;
    if (!first) throw new Error('Expected at least one person in the report');
    const pdf = await renderCommitmentReportPdf({
      ...report,
      people: Array.from({ length: 25 }, (_, index) => ({
        ...first,
        name: `Person ${index}`,
        commitments: first.commitments.map((commitment) => ({
          ...commitment,
          action: 'Practice one difficult conversation each week. '.repeat(12),
        })),
      })),
    });
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
  });
});
