/**
 * Shared rules for the commitments (SMART goals) written in each 5% Reflection.
 * Every reflection has one commitment per area, stored in `<area>_action`, and
 * the employee ticks it off by setting `<area>_action_completed_at`.
 *
 * Pure and client-safe: used by the API, the reminder job, the PDF report, and the UI.
 */

export const COMMITMENT_AREAS = ['work', 'family', 'personal'] as const;
export type CommitmentArea = (typeof COMMITMENT_AREAS)[number];

export const COMMITMENT_AREA_LABELS: Record<CommitmentArea, string> = {
  work: 'Work',
  family: 'Family',
  personal: 'Personal',
};

export type CommitmentCompletionColumn = `${CommitmentArea}_action_completed_at`;

export function commitmentCompletionColumn(area: CommitmentArea): CommitmentCompletionColumn {
  return `${area}_action_completed_at`;
}

export type CommitmentFields = {
  work_action: string;
  family_action: string;
  personal_action: string;
  work_action_completed_at?: string | null;
  family_action_completed_at?: string | null;
  personal_action_completed_at?: string | null;
};

/** Explicit select list for routes that only need commitment data. */
export const COMMITMENT_COLUMNS =
  'id, user_id, month_key, work_action, family_action, personal_action, work_action_completed_at, family_action_completed_at, personal_action_completed_at';

export type Commitment = {
  area: CommitmentArea;
  label: string;
  action: string;
  completedAt: string | null;
};

export function toCommitments(record: CommitmentFields): Array<Commitment> {
  return COMMITMENT_AREAS.map((area) => ({
    area,
    label: COMMITMENT_AREA_LABELS[area],
    action: record[`${area}_action`],
    completedAt: record[commitmentCompletionColumn(area)] ?? null,
  }));
}

export function countCompletedCommitments(record: CommitmentFields): {
  done: number;
  total: number;
} {
  const done = COMMITMENT_AREAS.filter((area) =>
    Boolean(record[commitmentCompletionColumn(area)])
  ).length;
  return { done, total: COMMITMENT_AREAS.length };
}

/** Calendar date (YYYY-MM-DD) and month (YYYY-MM) in Manila, where the team works. */
export function getManilaDateParts(date: Date): { dateKey: string; monthKey: string } {
  const dateKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  return { dateKey, monthKey: dateKey.slice(0, 7) };
}

export function previousMonthKey(monthKey: string): string {
  const [year = 1970, month = 1] = monthKey.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 2, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export type ReminderCandidate = CommitmentFields & {
  id: string;
  user_id: string;
  month_key: string;
};

export type CommitmentReminderTarget = {
  userId: string;
  reflectionId: string;
  monthKey: string;
  openCount: number;
};

/**
 * Picks who to remind: each person's latest reflection only, when it is from
 * this month or last month (a reflection written at the end of a month sets
 * commitments for the next one) and still has an open commitment. People no
 * longer in the active audience are skipped.
 */
export function selectCommitmentReminderTargets(
  reflections: Array<ReminderCandidate>,
  activeUserIds: ReadonlySet<string>,
  now: Date
): Array<CommitmentReminderTarget> {
  const { monthKey: currentMonthKey } = getManilaDateParts(now);
  const oldestMonthKey = previousMonthKey(currentMonthKey);

  const latestByUser = new Map<string, ReminderCandidate>();
  for (const reflection of reflections) {
    const current = latestByUser.get(reflection.user_id);
    if (!current || reflection.month_key > current.month_key) {
      latestByUser.set(reflection.user_id, reflection);
    }
  }

  const targets: Array<CommitmentReminderTarget> = [];
  for (const reflection of latestByUser.values()) {
    if (!activeUserIds.has(reflection.user_id)) continue;
    if (reflection.month_key < oldestMonthKey) continue;

    const { done, total } = countCompletedCommitments(reflection);
    if (done >= total) continue;

    targets.push({
      userId: reflection.user_id,
      reflectionId: reflection.id,
      monthKey: reflection.month_key,
      openCount: total - done,
    });
  }

  return targets.sort((left, right) => left.userId.localeCompare(right.userId));
}

export function formatCommitmentMonth(monthKey: string): string {
  const [year, month] = monthKey.split('-').map(Number);
  if (!(year && month)) return monthKey;
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export const COMMITMENTS_PAGE_LINK =
  '/performance/self-evaluation?tab=five-percent&focus=commitments';

export type CommitmentReportReflection = CommitmentFields & {
  user_id: string;
  full_name: string;
  department_role: string;
};

export type CommitmentReportAudienceMember = {
  userId: string;
  fullName: string;
  departmentRole: string;
};

export type CommitmentReportPerson = {
  name: string;
  department: string;
  done: number;
  total: number;
  commitments: Array<Commitment>;
};

export type CommitmentReport = {
  monthKey: string;
  expectedCount: number;
  submittedCount: number;
  commitmentsDone: number;
  commitmentsTotal: number;
  allDoneCount: number;
  noneDoneCount: number;
  departments: Array<{ name: string; people: number; done: number; total: number }>;
  people: Array<CommitmentReportPerson>;
  pending: Array<{ name: string; department: string }>;
};

function byName<T extends { name: string }>(left: T, right: T): number {
  return left.name.localeCompare(right.name);
}

/**
 * Builds the commitment progress report for one reflection month. Names and
 * departments come from the current directory when the person is still active,
 * falling back to the snapshot saved with their reflection.
 */
export function buildCommitmentReport(
  monthKey: string,
  reflections: Array<CommitmentReportReflection>,
  audience: Array<CommitmentReportAudienceMember>
): CommitmentReport {
  const audienceById = new Map(audience.map((member) => [member.userId, member]));
  const submittedIds = new Set(reflections.map((reflection) => reflection.user_id));

  const people: Array<CommitmentReportPerson> = reflections
    .map((reflection) => {
      const member = audienceById.get(reflection.user_id);
      const { done, total } = countCompletedCommitments(reflection);
      return {
        name: member?.fullName || reflection.full_name,
        department: member?.departmentRole || reflection.department_role,
        done,
        total,
        commitments: toCommitments(reflection),
      };
    })
    .sort(byName);

  const departmentTotals = new Map<string, { people: number; done: number; total: number }>();
  for (const person of people) {
    const entry = departmentTotals.get(person.department) ?? { people: 0, done: 0, total: 0 };
    entry.people += 1;
    entry.done += person.done;
    entry.total += person.total;
    departmentTotals.set(person.department, entry);
  }

  const pending = audience
    .filter((member) => !submittedIds.has(member.userId))
    .map((member) => ({ name: member.fullName, department: member.departmentRole }))
    .sort(byName);

  return {
    monthKey,
    expectedCount: people.length + pending.length,
    submittedCount: people.length,
    commitmentsDone: people.reduce((sum, person) => sum + person.done, 0),
    commitmentsTotal: people.reduce((sum, person) => sum + person.total, 0),
    allDoneCount: people.filter((person) => person.done === person.total).length,
    noneDoneCount: people.filter((person) => person.done === 0).length,
    departments: [...departmentTotals.entries()]
      .map(([name, totals]) => ({ name, ...totals }))
      .sort(byName),
    people,
    pending,
  };
}
