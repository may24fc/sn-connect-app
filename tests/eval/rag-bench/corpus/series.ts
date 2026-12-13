import type { Rng } from './prng';
import {
  FILLER_PROJECTS,
  FILLER_VENDORS,
  MONTHS,
  MONTHS_SHORT,
  PEOPLE,
  REGIONS,
  SITES,
} from './roster';

/**
 * Meeting series and their text banks. Every note is assembled from standing sections whose
 * paragraphs come from shared and per-family sentence banks with seeded slot fills, so about
 * three quarters of a series' vocabulary recurs in every meeting (near-duplication) and the
 * numbers in recurring KPIs drift from meeting to meeting.
 *
 * Filler slots never produce a planted value's shape: money is whole hundreds, there is no
 * "headcount of", "owned by", "the week of" or vendor/codename name from the planted pools.
 */

export type Family = 'ops' | 'finance' | 'leadership' | 'product' | 'board' | 'site' | 'oneoff';

export interface SeriesDef {
  slug: string;
  name: string;
  role: 'target' | 'distractor';
  family: Family;
  /** Chunk-count target per note: triangular(min, mode, max). */
  chunks: readonly [number, number, number];
  rollCall: boolean;
  /** Meeting days (`YYYY-MM-DD`), oldest first. */
  dates: (rng: Rng) => Array<string>;
  /** Section headings in order; the body headings repeat until the note is long enough. */
  opening: ReadonlyArray<string>;
  body: ReadonlyArray<string>;
  closing: ReadonlyArray<string>;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

export const FIRST_DAY = '2025-01-06';
export const LAST_DAY = '2026-11-27';

function addDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Every `step` days from the first `weekday` (0 = Sunday) on or after `from`, up to `to`. */
export function every(step: number, weekday: number, from = FIRST_DAY, to = LAST_DAY) {
  let day = from;
  while (new Date(`${day}T00:00:00Z`).getUTCDay() !== weekday) day = addDays(day, 1);
  const out: Array<string> = [];
  for (; day <= to; day = addDays(day, step)) out.push(day);
  return out;
}

/** The `nth` (1-based) `weekday` of each month in range. */
export function monthly(weekday: number, nth: number, from = FIRST_DAY, to = LAST_DAY) {
  const out: Array<string> = [];
  const start = new Date(`${from.slice(0, 7)}-01T00:00:00Z`);
  for (let d = start; d.toISOString().slice(0, 10) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) {
    let day = d.toISOString().slice(0, 10);
    while (new Date(`${day}T00:00:00Z`).getUTCDay() !== weekday) day = addDays(day, 1);
    day = addDays(day, 7 * (nth - 1));
    if (day >= from && day <= to) out.push(day);
  }
  return out;
}

/** Keeps `count` of `days`, always keeping the most recent `keepLast`. */
function thin(rng: Rng, days: Array<string>, count: number, keepLast = 0): Array<string> {
  if (days.length <= count) return days;
  const fixed = days.slice(days.length - keepLast);
  const rest = rng.shuffle(days.slice(0, days.length - keepLast)).slice(0, count - keepLast);
  return [...rest, ...fixed].sort();
}

/** `Weekly Ops Huddle — 23 Nov 2026` */
export function titleFor(name: string, day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return `${name} — ${d} ${MONTHS_SHORT[m - 1]} ${y}`;
}

/** `23 November 2026` */
export function longDate(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

export { addDays };

// ---------------------------------------------------------------------------
// Series
// ---------------------------------------------------------------------------

const ONE_OFF_DAYS = [
  '2025-02-19',
  '2025-04-09',
  '2025-06-24',
  '2025-08-13',
  '2025-09-30',
  '2025-11-18',
  '2026-01-21',
  '2026-03-11',
  '2026-04-28',
  '2026-06-17',
  '2026-07-29',
  '2026-09-09',
  '2026-10-21',
  '2026-11-11',
];

export const SERIES: ReadonlyArray<SeriesDef> = [
  {
    slug: 'ops-huddle',
    name: 'Weekly Ops Huddle',
    role: 'target',
    family: 'ops',
    chunks: [4, 8, 14],
    rollCall: true,
    // Mondays; the last eight weeks are always present ("last week's huddle").
    dates: (rng) => thin(rng, every(7, 1), 70, 8),
    opening: ['Roll call', 'Safety moment'],
    body: ['Last week in numbers', 'Site updates', 'Blockers', 'Customer issues', 'Fleet'],
    closing: ['Actions'],
  },
  {
    slug: 'finance-review',
    name: 'Fortnightly Finance Review',
    role: 'target',
    family: 'finance',
    chunks: [8, 13, 24],
    rollCall: true,
    dates: (rng) => thin(rng, every(14, 2, '2025-03-04'), 40, 4),
    opening: ['Roll call', 'Cash position'],
    body: ['Spend against budget', 'Approvals', 'Forecast', 'Receivables', 'Vendor contracts'],
    closing: ['Decisions and actions'],
  },
  {
    slug: 'leadership-review',
    name: 'Monthly Leadership Review',
    role: 'target',
    family: 'leadership',
    chunks: [13, 20, 30],
    rollCall: true,
    dates: () => monthly(4, 1, '2025-01-01'),
    opening: ['Roll call', 'Opening remarks'],
    body: ['People', 'Operations', 'Finance', 'Strategy', 'Risks'],
    closing: ['Decisions', 'Next month'],
  },
  {
    slug: 'product-sync',
    name: 'Product Sync',
    role: 'target',
    family: 'product',
    chunks: [6, 11, 18],
    rollCall: true,
    dates: (rng) => thin(rng, every(28, 3, '2025-01-08'), 25),
    opening: ['Roll call'],
    body: ['Release status', 'Customer feedback', 'Roadmap', 'Quality', 'Dependencies'],
    closing: ['Actions'],
  },
  {
    slug: 'board-prep',
    name: 'Quarterly Board Prep',
    role: 'target',
    family: 'board',
    chunks: [26, 32, 40],
    rollCall: true,
    dates: () =>
      ['2025-02-12', '2025-05-14', '2025-08-13', '2025-11-12'].concat([
        '2026-02-11',
        '2026-05-13',
        '2026-08-12',
        '2026-11-04',
      ]),
    opening: ['Roll call', 'Purpose of the session'],
    body: [
      'Quarter in review',
      'Financial statements',
      'Operational performance',
      'People and culture',
      'Strategic initiatives',
      'Risk register',
      'Board questions to prepare',
    ],
    closing: ['Board pack actions'],
  },
  {
    slug: 'one-off',
    name: '',
    role: 'target',
    family: 'oneoff',
    chunks: [4, 9, 20],
    rollCall: false,
    dates: () => ONE_OFF_DAYS,
    opening: ['Background'],
    body: ['Discussion', 'Options considered', 'Findings', 'Open questions'],
    closing: ['Outcome'],
  },
  // Distractors: neighbouring series with shared vocabulary and no planted facts.
  {
    slug: 'north-standup',
    name: 'North Region Standup',
    role: 'distractor',
    family: 'ops',
    chunks: [5, 10, 17],
    rollCall: true,
    dates: (rng) => thin(rng, every(7, 3), 80),
    opening: ['Roll call'],
    body: ['Region numbers', 'Site updates', 'Blockers', 'Fleet', 'Customer issues'],
    closing: ['Actions'],
  },
  {
    slug: 'coastal-standup',
    name: 'Coastal Region Standup',
    role: 'distractor',
    family: 'ops',
    chunks: [5, 10, 17],
    rollCall: true,
    dates: (rng) => thin(rng, every(7, 2), 80),
    opening: ['Roll call'],
    body: ['Region numbers', 'Site updates', 'Blockers', 'Fleet', 'Customer issues'],
    closing: ['Actions'],
  },
  {
    slug: 'site-walkthrough',
    name: 'Site Walkthrough',
    role: 'distractor',
    family: 'site',
    chunks: [6, 13, 28],
    rollCall: true,
    dates: (rng) => thin(rng, every(7, 4), 95),
    opening: ['Walk party'],
    body: ['Housekeeping', 'Equipment', 'Hazards observed', 'Stock areas', 'Amenities'],
    closing: ['Follow-ups'],
  },
  {
    slug: 'ops-checkin',
    name: 'Weekly Ops Check-in',
    role: 'distractor',
    family: 'ops',
    chunks: [5, 9, 15],
    rollCall: true,
    dates: (rng) => thin(rng, every(7, 5), 95),
    opening: ['Roll call', 'Safety moment'],
    body: ['Last week in numbers', 'Site updates', 'Blockers', 'Customer issues', 'Fleet'],
    closing: ['Actions'],
  },
  {
    slug: 'finance-ops',
    name: 'Finance Operations Sync',
    role: 'distractor',
    family: 'finance',
    chunks: [14, 25, 38],
    rollCall: true,
    dates: (rng) => thin(rng, every(14, 4, '2025-01-09'), 50),
    opening: ['Roll call', 'Cash position'],
    body: ['Spend against budget', 'Payables', 'Forecast', 'Receivables', 'Month-end close'],
    closing: ['Actions'],
  },
];

/** One-off meetings: their own names (each is a single note). */
export const ONE_OFF_NAMES = [
  'Leadership Offsite',
  'Vendor Evaluation: Warehouse Scanners',
  'Incident Retrospective: Depot Power Outage',
  'Vendor Evaluation: Payroll Bureau',
  'Planning Workshop: Peak Season',
  'Incident Retrospective: Delivery Delays',
  'Leadership Offsite',
  'Vendor Evaluation: Cleaning Contract',
  'Process Workshop: Returns',
  'Incident Retrospective: Data Entry Backlog',
  'Vendor Evaluation: Telematics',
  'Planning Workshop: Budget Season',
  'Incident Retrospective: Stock Count Variance',
  'Vendor Evaluation: Uniform Supplier',
] as const;

// ---------------------------------------------------------------------------
// Sentence banks
// ---------------------------------------------------------------------------

const SHARED = [
  '{p} opened by thanking everyone for joining and asked that updates stay short so the group could finish on time.',
  'The group agreed to keep the standing items unchanged for now and to revisit the format next month.',
  '{p} noted that {project} was still moving, although more slowly than planned, and that nobody was blocked on it yet.',
  'There was a short discussion about meeting cadence; most people preferred to keep the current rhythm.',
  '{p} reminded the group that leave requests for the coming period should go in through the usual form by {day}.',
  '{p2} said the team had been stretched over the past fortnight but morale was holding up well.',
  'It was agreed that anything not resolved in the room would be picked up offline by the people involved.',
  '{p} asked whether {project} needed a separate session; the group felt the regular slot was enough for now.',
  'A reminder went out that the shared calendar is the source of truth for rosters and room bookings.',
  '{p2} raised the point that handovers between shifts were still inconsistent at the {site}.',
  'The notes from the previous meeting were accepted without changes.',
  '{p} pointed out that the same question had come up three meetings in a row and suggested writing the answer down once.',
  'Nobody had anything further on the standing items, so the group moved on.',
  '{p2} mentioned that {vendor} had been slow to respond to emails and would be followed up by phone.',
  'The group spent a few minutes on housekeeping: the meeting room booking, the dial-in link and the notes template.',
  '{p} confirmed that the quarterly survey would go out as usual and asked managers to encourage responses.',
  'Several people said the new reporting view was easier to read than the old spreadsheet.',
  '{p2} flagged that two people would be away on {day} and asked for cover to be arranged.',
  '{p} suggested that the team celebrate the recent run of on-time deliveries at the end of the month.',
  'There was general agreement that the priority for the next few weeks is consistency rather than new initiatives.',
  '{p} asked everyone to check that their open actions in the tracker were still accurate.',
  'A question came up about training records; {p2} will confirm where the latest copies are kept.',
  'The group noted that {project} depends on the same people as several other pieces of work.',
  '{p} said the team would try a shorter written update before the meeting to save time in the room.',
  'It was noted that the dial-in quality had improved since the room equipment was replaced.',
];

const FAMILY: Record<Family, ReadonlyArray<string>> = {
  ops: [
    'Dispatch volume last week was {count} consignments, with on-time delivery at {pct}.',
    'The {site} reported {n} near-miss reports, all minor, and walked through what had changed since.',
    '{p} said picking accuracy at the {site} was {pct}, roughly in line with the previous week.',
    'Two vans were off the road for scheduled servicing and the {region} run was covered by a hire vehicle from {vendor}.',
    'Customer complaints were down to {n} for the week, mostly about delivery windows rather than damaged goods.',
    'The overnight shift at the {site} finished the backlog of returns ahead of schedule.',
    '{p2} asked for the loading dock roster to be published by {day} so drivers can plan around it.',
    'The safety moment covered manual handling, with a reminder to use the trolleys for anything over the weight limit.',
    'The {region} team said traffic works near the {site} were adding twenty minutes to morning runs.',
    '{p} reported that the stock count at the {site} matched the system within {pct}.',
    'Fuel spend was {money} for the week, which the group felt was reasonable given the extra runs.',
    'A pallet jack at the {site} was tagged out and a replacement has been ordered through {vendor}.',
    'The help desk queue for drivers had {n} open tickets at the start of the meeting.',
    '{p2} said the new route sheets had cut the morning briefing from fifteen minutes to ten.',
    'Overtime hours were {count} across all sites, with most of it at the {site}.',
  ],
  finance: [
    'Cash at bank closed the period at {money} above the minimum balance set by the policy.',
    'Spend against budget for the period was {pct} of plan, with the largest variance in freight.',
    '{p} walked through the aged receivables; {n} accounts were more than sixty days overdue.',
    'Payables were processed on time and the next payment run is scheduled for {day}.',
    'The forecast for the quarter was held, with a small upside from lower fuel prices.',
    '{p2} reported that the month-end close took {n} working days, one fewer than last time.',
    'Discretionary spend over {money} still needs a second approver under the delegation policy.',
    'The group reviewed the contract register; {vendor} is due for renewal in the coming quarter.',
    '{p} asked cost centre owners to send their accrual estimates by {day}.',
    'Bank fees were {money} for the period, which is higher than expected and will be queried.',
    'Insurance premiums were paid in full and the certificates have been filed.',
    'The purchase order backlog was down to {n} items awaiting goods receipt.',
    '{p2} noted that two invoices from {vendor} had been coded to the wrong cost centre and were corrected.',
    'The capital expenditure tracker shows {pct} of the annual allocation committed so far.',
    'Petty cash was reconciled across all sites with no differences above {money}.',
  ],
  leadership: [
    'Engagement scores from the pulse survey were {pct}, up slightly on last quarter.',
    '{p} summarised the month: steady volumes, good safety results and two roles still open.',
    'The group discussed succession cover for key roles and agreed to revisit it at the next review.',
    'Turnover for the rolling twelve months was {pct}, inside the target range.',
    '{p2} gave an update on the {region} region, where demand has been stronger than forecast.',
    'Customer retention remained high, with {n} accounts renewed during the month.',
    'The risk register was reviewed and no new high-rated risks were added.',
    '{p} asked each leader to name one process that could be simplified before the end of the year.',
    'The strategy refresh is on track, with workshops planned for every region.',
    '{p2} raised a concern about workload in the {site} team and proposed a temporary contractor.',
    'Training completion across the business was {pct} for mandatory modules.',
    'The group agreed the internal newsletter should carry more frontline stories.',
    'Recruitment lead times averaged {n} weeks, longer than the group would like.',
    '{p} reported that the leadership development cohort had completed its second module.',
    'Operating margin for the month was {pct}, slightly ahead of plan.',
  ],
  product: [
    'The last release shipped on schedule with {n} fixes and one small feature.',
    '{p} demoed the updated booking screen; feedback from the pilot users was mostly positive.',
    'The bug backlog stands at {count} open items, with {n} rated high priority.',
    'Customer feedback this cycle focused on notification timing and search speed.',
    '{p2} said the integration with {vendor} was still waiting on their test environment.',
    'Automated test coverage on the core flows is now at {pct}.',
    'The roadmap for the next quarter keeps the same three themes: reliability, reporting and mobile.',
    '{p} raised the idea of a short beta programme with two regions before wider release.',
    'Support tickets tagged to the product were down to {n} for the month.',
    'The design team shared early sketches of the new dashboard for comment.',
    '{p2} noted that the release checklist had caught two configuration issues before go-live.',
    'Page load time for the main screens averaged {n} hundred milliseconds in the last week.',
    'The group agreed to retire the old export screen once the new reports cover its uses.',
    '{p} asked for usage numbers on the mobile app before the next roadmap discussion.',
    'Accessibility fixes from the last audit are {pct} complete.',
  ],
  board: [
    'The board pack will open with a one-page summary of the quarter, followed by the detailed reports.',
    'Revenue for the quarter was {pct} of plan, driven mainly by the {region} region.',
    '{p} will present the financial statements and take questions on working capital.',
    'The risk register section needs updated ratings for the three operational risks.',
    'Directors asked last quarter for more detail on safety leading indicators; {p2} will add a page.',
    'The draft pack runs to {n} pages and the aim is to bring it under fifty.',
    'Capital projects are tracking to budget, with one minor delay at the {site}.',
    '{p} suggested anticipating questions on wage growth and the enterprise agreement.',
    'The people section will cover turnover at {pct}, engagement and training completion.',
    'Customer concentration remains a standing board question; the top ten accounts are {pct} of revenue.',
    '{p2} will check that the audit committee minutes are attached as an appendix.',
    'The strategy update will show progress against the three-year plan milestones.',
    'Cash flow forecasts for the next two quarters were reviewed and look comfortable.',
    'The group agreed to circulate the draft pack internally a week before the deadline.',
    '{p} reminded everyone that board papers must not be forwarded outside the leadership group.',
  ],
  site: [
    'The walk party started at the main gate and followed the marked pedestrian route.',
    'Housekeeping at the {site} was generally good, with one cluttered aisle near the dock.',
    'Fire extinguishers were in date and the evacuation map by the entrance had been updated.',
    '{p} noted a cracked floor tile near the staff room that should be fixed before it gets worse.',
    'Racking inspections were current and no damaged uprights were found on this walk.',
    'The first aid kit in the dispatch office was missing some items and {p2} will restock it.',
    'Lighting in the rear yard is still poor after dark; a quote from {vendor} is pending.',
    'The amenities block was clean, although the hand dryer was out of order again.',
    'Stock was stored within the marked bays apart from {n} pallets near the roller door.',
    '{p} observed that hi-vis vests were being worn consistently in the yard.',
    'The forklift charging area was tidy and the eyewash station had been tested this month.',
    'Signage at the pedestrian crossing has faded and needs repainting.',
    '{p2} reported that the spill kit had been used last week and was refilled.',
    'Waste bins were emptied on schedule and recycling was correctly separated.',
    'The group spent some time in the cold room, where temperature logs were complete.',
  ],
  oneoff: [
    'The session was called to work through the issue properly rather than in the weekly meetings.',
    '{p} set out the background and the questions the group needed to answer by the end.',
    'Several options were discussed, with their costs, risks and the effort needed from the team.',
    '{p2} shared notes from conversations with the people most affected.',
    'The group agreed the criteria first and then scored each option against them.',
    'A timeline was sketched on the whiteboard, with the main dependencies marked.',
    'Concerns were raised about the timing, given the peak period later in the year.',
    '{p} summarised what was known, what was assumed and what still needed checking.',
    'The discussion returned several times to the question of who should own the follow-up.',
    '{p2} suggested a short trial before committing to anything larger.',
    'References from other customers were reviewed and were broadly positive.',
    'The group noted that the cost estimates were rough and would need firming up.',
    'There was agreement that communication to the wider team should happen within a week.',
    'Lessons from the last similar exercise were read out and discussed.',
    '{p} thanked everyone for the open discussion and the preparation that went into it.',
  ],
};

// ---------------------------------------------------------------------------
// Assembly helpers
// ---------------------------------------------------------------------------

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] as const;

/** Whole hundreds only: a planted amount always has non-zero tens. */
function fillerMoney(rng: Rng): string {
  return `$${(rng.int(12, 980) * 100).toLocaleString('en-US')}`;
}

export function fillSlots(template: string, rng: Rng, people: ReadonlyArray<string>): string {
  const p = rng.pick(people);
  let p2 = rng.pick(people);
  if (p2 === p) p2 = rng.pick(PEOPLE);
  return template
    .replaceAll('{p}', p)
    .replaceAll('{p2}', p2)
    .replaceAll('{site}', rng.pick(SITES))
    .replaceAll('{region}', rng.pick(REGIONS))
    .replaceAll('{vendor}', rng.pick(FILLER_VENDORS))
    .replaceAll('{project}', rng.pick(FILLER_PROJECTS))
    .replaceAll('{pct}', `${rng.int(60, 99)}.${rng.int(0, 9)}%`)
    .replaceAll('{count}', rng.int(1_100, 9_800).toLocaleString('en-US'))
    .replaceAll('{n}', String(rng.int(2, 19)))
    .replaceAll('{money}', fillerMoney(rng))
    .replaceAll('{day}', rng.pick(WEEKDAYS));
}

/** A paragraph of 4 to 6 sentences, mostly from the family bank. */
export function paragraph(rng: Rng, family: Family, people: ReadonlyArray<string>): string {
  const count = rng.int(4, 6);
  const sentences: Array<string> = [];
  const used = new Set<string>();
  while (sentences.length < count) {
    const bank = rng.next() < 0.6 ? FAMILY[family] : SHARED;
    const template = rng.pick(bank);
    if (used.has(template)) continue;
    used.add(template);
    sentences.push(fillSlots(template, rng, people));
  }
  return sentences.join(' ');
}

/** The roll call paragraph: who was present and who sent apologies. */
export function rollCall(attendees: ReadonlyArray<string>, apologies: ReadonlyArray<string>) {
  const present = `Present: ${attendees.join(', ')}.`;
  return apologies.length > 0 ? `${present} Apologies: ${apologies.join(', ')}.` : present;
}
