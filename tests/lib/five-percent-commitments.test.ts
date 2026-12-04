import { describe, expect, it } from 'vitest';
import { buildCommitmentReminderMessage } from '../../apps/web/src/lib/performance/five-percent-commitment-reminders';
import { renderCommitmentReportPdf } from '../../apps/web/src/lib/performance/five-percent-commitment-report-pdf';
import {
  type ReminderCandidate,
  buildCommitmentReport,
  selectCommitmentReminderTargets,
} from '../../apps/web/src/lib/performance/five-percent-commitments';

const DONE = '2026-12-01T02:00:00.000Z';

function reflection(
  overrides: Partial<ReminderCandidate> & Pick<ReminderCandidate, 'id' | 'user_id' | 'month_key'>
): ReminderCandidate {
  return {
    work_action: 'Ship the onboarding checklist',
    family_action: 'Sunday dinner with my parents',
    personal_action: 'Run 3 times a week',
    work_action_completed_at: null,
    family_action_completed_at: null,
    personal_action_completed_at: null,
    ...overrides,
  };
}

describe('selectCommitmentReminderTargets', () => {
  // Monday 2026-12-07 09:00 in Manila.
  const now = new Date('2026-12-07T01:00:00.000Z');

  it("reminds only from each person's latest reflection, counting open commitments", () => {
    const targets = selectCommitmentReminderTargets(
      [
        reflection({ id: 'old', user_id: 'ana', month_key: '2026-10' }),
        reflection({
          id: 'nov',
          user_id: 'ana',
          month_key: '2026-11',
          work_action_completed_at: DONE,
        }),
      ],
      new Set(['ana']),
      now
    );

    expect(targets).toEqual([
      { userId: 'ana', reflectionId: 'nov', monthKey: '2026-11', openCount: 2 },
    ]);
  });

  it('skips finished, stale, and inactive people', () => {
    const targets = selectCommitmentReminderTargets(
      [
        reflection({
          id: 'all-done',
          user_id: 'ben',
          month_key: '2026-12',
          work_action_completed_at: DONE,
          family_action_completed_at: DONE,
          personal_action_completed_at: DONE,
        }),
        reflection({ id: 'stale', user_id: 'cy', month_key: '2026-10' }),
        reflection({ id: 'left', user_id: 'dee', month_key: '2026-12' }),
      ],
      new Set(['ben', 'cy']),
      now
    );

    expect(targets).toEqual([]);
  });

  it('uses the Manila calendar month at a UTC month boundary', () => {
    // 2026-12-01 07:00 Manila is still 2026-11-30 in UTC, so October is now stale.
    const targets = selectCommitmentReminderTargets(
      [reflection({ id: 'oct', user_id: 'eli', month_key: '2026-10' })],
      new Set(['eli']),
      new Date('2026-11-30T23:00:00.000Z')
    );

    expect(targets).toEqual([]);
  });
});

describe('buildCommitmentReminderMessage', () => {
  it('names the reflection month and the open count', () => {
    expect(buildCommitmentReminderMessage({ monthKey: '2026-11', openCount: 1 })).toContain(
      '1 open commitment from your November 2026 5% Reflection'
    );
    expect(buildCommitmentReminderMessage({ monthKey: '2026-11', openCount: 3 })).toMatch(
      /^None of the 3 commitments/
    );
  });
});

describe('buildCommitmentReport', () => {
  const audience = [
    { userId: 'ana', fullName: 'Ana Cruz', departmentRole: 'Marketing' },
    { userId: 'ben', fullName: 'Ben Uy', departmentRole: 'Marketing' },
    { userId: 'cy', fullName: 'Cy Lim', departmentRole: 'Operations' },
  ];

  const report = buildCommitmentReport(
    '2026-11',
    [
      {
        ...reflection({ id: 'r1', user_id: 'ben', month_key: '2026-11' }),
        work_action_completed_at: DONE,
        family_action_completed_at: DONE,
        personal_action_completed_at: DONE,
        full_name: 'Benjamin Uy',
        department_role: 'Marketing',
      },
      {
        ...reflection({ id: 'r2', user_id: 'ana', month_key: '2026-11' }),
        full_name: 'Ana Cruz',
        department_role: 'Marketing',
      },
      {
        ...reflection({
          id: 'r3',
          user_id: 'former',
          month_key: '2026-11',
          family_action_completed_at: DONE,
        }),
        full_name: 'Former Teammate',
        department_role: 'Finance',
      },
    ],
    audience
  );

  it('totals commitments and lists who has not submitted', () => {
    expect(report).toMatchObject({
      expectedCount: 4,
      submittedCount: 3,
      commitmentsDone: 4,
      commitmentsTotal: 9,
      allDoneCount: 1,
      noneDoneCount: 1,
      pending: [{ name: 'Cy Lim', department: 'Operations' }],
    });
    expect(report.departments).toEqual([
      { name: 'Finance', people: 1, done: 1, total: 3 },
      { name: 'Marketing', people: 2, done: 3, total: 6 },
    ]);
  });

  it('prefers the current directory name and falls back to the saved snapshot', () => {
    expect(report.people.map((person) => person.name)).toEqual([
      'Ana Cruz',
      'Ben Uy',
      'Former Teammate',
    ]);
  });

  it('renders a PDF, including long commitment text', async () => {
    const [first] = report.people;
    if (!first) throw new Error('Expected at least one person in the report');
    const longReport = {
      ...report,
      people: Array.from({ length: 25 }, (_, index) => ({
        ...first,
        name: `Person ${index}`,
        commitments: first.commitments.map((commitment) => ({
          ...commitment,
          action: 'Practice one difficult conversation each week. '.repeat(12),
        })),
      })),
    };

    const pdf = await renderCommitmentReportPdf(longReport, new Date('2026-12-03T02:00:00Z'));
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
  });
});
