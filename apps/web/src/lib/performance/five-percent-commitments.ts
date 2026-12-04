/**
 * Shared rules for the commitments (SMART goals) written in each 5% Reflection.
 * Every reflection has one commitment per area, stored in `<area>_action`.
 * The employee ticks it off (`<area>_action_completed_at`), or, once it is past
 * its deadline and not done, archives it with a reason
 * (`<area>_action_archived_at`, `<area>_action_missed_reason`).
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

export const MISSED_REASON_MIN_LENGTH = 10;
export const MISSED_REASON_MAX_LENGTH = 500;

/**
 * Tick boxes launched on 2026-12-03, so earlier reflections (due by 2026-11-30)
 * are not tracked: their commitments never become overdue and are not archived.
 */
export const DEFAULT_COMMITMENT_TRACKING_START_MONTH = '2026-11';

/** Server-only override so real-stack tests can seed overdue commitments from past months. */
export function getCommitmentTrackingStartMonth(): string {
  const override = process.env.FIVE_PERCENT_COMMITMENT_TRACKING_START_MONTH;
  return override && /^\d{4}-\d{2}$/.test(override)
    ? override
    : DEFAULT_COMMITMENT_TRACKING_START_MONTH;
}

export function commitmentCompletionColumn(area: CommitmentArea) {
  return `${area}_action_completed_at` as const;
}

export function commitmentArchivedColumn(area: CommitmentArea) {
  return `${area}_action_archived_at` as const;
}

export function commitmentReasonColumn(area: CommitmentArea) {
  return `${area}_action_missed_reason` as const;
}

export type CommitmentFields = {
  work_action: string;
  family_action: string;
  personal_action: string;
  work_action_completed_at?: string | null;
  family_action_completed_at?: string | null;
  personal_action_completed_at?: string | null;
  work_action_archived_at?: string | null;
  family_action_archived_at?: string | null;
  personal_action_archived_at?: string | null;
  work_action_missed_reason?: string | null;
  family_action_missed_reason?: string | null;
  personal_action_missed_reason?: string | null;
};

/** Explicit select list for routes that only need commitment data. */
export const COMMITMENT_COLUMNS = [
  'id',
  'user_id',
  'month_key',
  ...COMMITMENT_AREAS.flatMap((area) => [
    `${area}_action`,
    commitmentCompletionColumn(area),
    commitmentArchivedColumn(area),
    commitmentReasonColumn(area),
  ]),
].join(', ');

export type Commitment = {
  area: CommitmentArea;
  label: string;
  action: string;
  completedAt: string | null;
  archivedAt: string | null;
  reason: string | null;
};

export function toCommitments(record: CommitmentFields): Array<Commitment> {
  return COMMITMENT_AREAS.map((area) => ({
    area,
    label: COMMITMENT_AREA_LABELS[area],
    action: record[`${area}_action`],
    completedAt: record[commitmentCompletionColumn(area)] ?? null,
    archivedAt: record[commitmentArchivedColumn(area)] ?? null,
    reason: record[commitmentReasonColumn(area)] ?? null,
  }));
}

function parseMonthKey(monthKey: string): [number, number] {
  const [year = 1970, month = 1] = monthKey.split('-').map(Number);
  return [year, month];
}

function formatMonthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function addMonths(monthKey: string, months: number): string {
  const [year, month] = parseMonthKey(monthKey);
  return formatMonthKey(new Date(Date.UTC(year, month - 1 + months, 1)));
}

/** Last day (YYYY-MM-DD) of the month after the reflection month: the commitment's due date. */
export function commitmentDueDate(monthKey: string): string {
  const [year, month] = parseMonthKey(monthKey);
  return new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
}

/** The instant a commitment becomes overdue: midnight Manila (UTC+8) after its due date. */
export function commitmentDeadline(monthKey: string): Date {
  const [year, month] = parseMonthKey(monthKey);
  return new Date(Date.UTC(year, month + 1, 1) - 8 * 60 * 60 * 1000);
}

export type CommitmentStatus = 'open' | 'done' | 'done_late' | 'overdue' | 'not_done';

export function getCommitmentStatus(
  monthKey: string,
  commitment: Pick<Commitment, 'completedAt' | 'archivedAt'>,
  now: Date,
  trackingStartMonth: string = DEFAULT_COMMITMENT_TRACKING_START_MONTH
): CommitmentStatus {
  const deadline = commitmentDeadline(monthKey).getTime();
  if (commitment.completedAt) {
    return new Date(commitment.completedAt).getTime() < deadline ? 'done' : 'done_late';
  }
  if (commitment.archivedAt) return 'not_done';
  if (monthKey < trackingStartMonth) return 'open';
  return now.getTime() >= deadline ? 'overdue' : 'open';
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

/** Whole days from today (Manila) to the due date; negative once past due. */
export function daysUntilDue(monthKey: string, now: Date): number {
  const today = Date.parse(`${getManilaDateParts(now).dateKey}T00:00:00Z`);
  const due = Date.parse(`${commitmentDueDate(monthKey)}T00:00:00Z`);
  return Math.round((due - today) / 86_400_000);
}

export type CommitmentItem = Commitment & {
  reflectionId: string;
  monthKey: string;
  dueDate: string;
};

export type MyCommitments = {
  latestMonthKey: string | null;
  /** Server-side tracking start, so the client computes the same statuses. */
  trackingStartMonth: string;
  items: Array<CommitmentItem>;
};

export function toCommitmentItems(
  row: CommitmentFields & { id: string; month_key: string }
): Array<CommitmentItem> {
  return toCommitments(row).map((commitment) => ({
    ...commitment,
    reflectionId: row.id,
    monthKey: row.month_key,
    dueDate: commitmentDueDate(row.month_key),
  }));
}

export type CommitmentWithStatus = CommitmentItem & { status: CommitmentStatus };

/**
 * Current = everything from the latest reflection, plus open or overdue
 * commitments from earlier ones. Archive = everything else (not done with a
 * reason, or done commitments from earlier reflections), newest month first.
 */
export function splitCommitments(
  data: MyCommitments,
  now: Date
): { current: Array<CommitmentWithStatus>; archive: Array<CommitmentWithStatus> } {
  const current: Array<CommitmentWithStatus> = [];
  const archive: Array<CommitmentWithStatus> = [];

  for (const item of data.items) {
    const status = getCommitmentStatus(item.monthKey, item, now, data.trackingStartMonth);
    const entry = { ...item, status };
    const isLatest = item.monthKey === data.latestMonthKey;
    if (status === 'not_done') archive.push(entry);
    else if (isLatest || status === 'open' || status === 'overdue') current.push(entry);
    else archive.push(entry);
  }

  const newestFirst = (left: CommitmentItem, right: CommitmentItem) =>
    right.monthKey.localeCompare(left.monthKey) ||
    COMMITMENT_AREAS.indexOf(left.area) - COMMITMENT_AREAS.indexOf(right.area);
  return { current: current.sort(newestFirst), archive: archive.sort(newestFirst) };
}

export type ReminderCandidate = CommitmentFields & {
  id: string;
  user_id: string;
  month_key: string;
};

export type CommitmentReminderTarget = {
  userId: string;
  openCount: number;
  overdueCount: number;
};

/**
 * Picks who to remind: active audience members with an open commitment or an
 * overdue one that has no reason yet.
 */
export function selectCommitmentReminderTargets(
  reflections: Array<ReminderCandidate>,
  activeUserIds: ReadonlySet<string>,
  now: Date,
  trackingStartMonth: string = DEFAULT_COMMITMENT_TRACKING_START_MONTH
): Array<CommitmentReminderTarget> {
  const counts = new Map<string, CommitmentReminderTarget>();

  for (const reflection of reflections) {
    if (!activeUserIds.has(reflection.user_id)) continue;
    if (reflection.month_key < trackingStartMonth) continue;

    for (const commitment of toCommitments(reflection)) {
      const status = getCommitmentStatus(reflection.month_key, commitment, now, trackingStartMonth);
      if (status !== 'open' && status !== 'overdue') continue;
      const entry = counts.get(reflection.user_id) ?? {
        userId: reflection.user_id,
        openCount: 0,
        overdueCount: 0,
      };
      if (status === 'open') entry.openCount += 1;
      else entry.overdueCount += 1;
      counts.set(reflection.user_id, entry);
    }
  }

  return [...counts.values()].sort((left, right) => left.userId.localeCompare(right.userId));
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

export function formatDueDate(dueDate: string): string {
  return new Date(`${dueDate}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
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
  commitments: Array<Commitment & { status: CommitmentStatus }>;
};

export type CommitmentReport = {
  monthKey: string;
  dueDate: string;
  expectedCount: number;
  submittedCount: number;
  commitmentsDone: number;
  commitmentsTotal: number;
  overdueCount: number;
  notDoneCount: number;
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
 * falling back to the snapshot saved with their reflection. Reasons are left
 * out: they stay visible to the employee and admins in the app only.
 */
export function buildCommitmentReport(
  monthKey: string,
  reflections: Array<CommitmentReportReflection>,
  audience: Array<CommitmentReportAudienceMember>,
  now: Date,
  trackingStartMonth: string = DEFAULT_COMMITMENT_TRACKING_START_MONTH
): CommitmentReport {
  const audienceById = new Map(audience.map((member) => [member.userId, member]));
  const submittedIds = new Set(reflections.map((reflection) => reflection.user_id));

  const people: Array<CommitmentReportPerson> = reflections
    .map((reflection) => {
      const member = audienceById.get(reflection.user_id);
      const commitments = toCommitments(reflection).map((commitment) => ({
        ...commitment,
        reason: null,
        status: getCommitmentStatus(monthKey, commitment, now, trackingStartMonth),
      }));
      return {
        name: member?.fullName || reflection.full_name,
        department: member?.departmentRole || reflection.department_role,
        done: commitments.filter((c) => c.status === 'done' || c.status === 'done_late').length,
        total: commitments.length,
        commitments,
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

  const statuses = people.flatMap((person) => person.commitments.map((c) => c.status));

  return {
    monthKey,
    dueDate: commitmentDueDate(monthKey),
    expectedCount: people.length + pending.length,
    submittedCount: people.length,
    commitmentsDone: people.reduce((sum, person) => sum + person.done, 0),
    commitmentsTotal: people.reduce((sum, person) => sum + person.total, 0),
    overdueCount: statuses.filter((status) => status === 'overdue').length,
    notDoneCount: statuses.filter((status) => status === 'not_done').length,
    departments: [...departmentTotals.entries()]
      .map(([name, totals]) => ({ name, ...totals }))
      .sort(byName),
    people,
    pending,
  };
}
