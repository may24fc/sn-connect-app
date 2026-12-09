export const UHP_MODULE_VALUES = ['client_tracker', 'portal_reminders', 'volume_points'] as const;
export type UhpModule = (typeof UHP_MODULE_VALUES)[number];

export const UHP_CLIENT_STATUS_VALUES = [
  'Prospect',
  'WE Presented',
  'WE form Filled',
  '5DC',
  '20DP',
  'Cold lead',
  'Warm lead',
  'TR/Friend',
  'Not Interested',
  'Client (Active)',
] as const;

export const UHP_CLIENT_TYPE_VALUES = [
  'Retail',
  'Recruitment',
  'Accountability Partner',
  'UHP Founders Health Audit',
  'Member',
  'Client',
] as const;

/** Always offered in the Source dropdown; sources added by users are merged in after these. */
export const UHP_CLIENT_SOURCE_DEFAULTS = [
  'Instagram',
  'Facebook',
  'LinkedIn',
  'TikTok',
  'Referral',
  'Website',
  'Event',
  // The bulk import's default source (UHP_IMPORT_DEFAULT_SOURCE), offered before the first import.
  '24FC',
] as const;

/** Defaults first, then other sources in alphabetical order, deduplicated case-insensitively. */
export function mergeUhpSourceOptions(sources: ReadonlyArray<string | null>): Array<string> {
  const seen = new Set<string>();
  const merged: Array<string> = [];
  const add = (value: string | null) => {
    const source = value?.trim().replace(/\s+/g, ' ');
    if (!source || seen.has(source.toLowerCase())) return;
    seen.add(source.toLowerCase());
    merged.push(source);
  };
  UHP_CLIENT_SOURCE_DEFAULTS.forEach(add);
  [...sources]
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => left.localeCompare(right))
    .forEach(add);
  return merged;
}

/** Accepts "instagram.com/name" as well as full URLs; returns null for blank input. */
export function normalizeUhpLink(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return /^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** Mirrors the API rule: an http(s) URL with a hostname. */
export function isUhpWebLink(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.includes('.');
  } catch {
    return false;
  }
}

/** Short label for a link, e.g. "instagram.com". */
export function uhpLinkLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export type UhpClientContact = {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
};

/** Duplicate-matching key for a name: trimmed, single-spaced, lower case. */
export function uhpNameKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Duplicate-matching key for an email: trimmed and lower case; null when blank. */
export function uhpEmailKey(value: string | null | undefined): string | null {
  return value?.trim().toLowerCase() || null;
}

/**
 * Duplicate-matching key for a phone: the last 9 digits, so "0405 536 369", "405536369", and
 * "+61 405 536 369" match. Null when there are fewer than 7 digits.
 */
export function uhpPhoneKey(value: string | null | undefined): string | null {
  const digits = (value ?? '').replace(/\D/g, '');
  return digits.length >= 7 ? digits.slice(-9) : null;
}

export function findUhpDuplicateClients(
  candidate: Omit<UhpClientContact, 'id'>,
  existing: Array<UhpClientContact>
): Array<UhpClientContact> {
  const name = uhpNameKey(candidate.name);
  const email = uhpEmailKey(candidate.email);
  const phone = uhpPhoneKey(candidate.phone);
  return existing.filter(
    (client) =>
      uhpNameKey(client.name) === name ||
      (email !== null && uhpEmailKey(client.email) === email) ||
      (phone !== null && uhpPhoneKey(client.phone) === phone)
  );
}

export const UHP_ATTACHMENTS_BUCKET = 'uhp-client-attachments';
export const UHP_ATTACHMENT_MAX_FILE_SIZE = 10 * 1024 * 1024;
export const UHP_ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

export function isUhpAttachmentMimeType(
  value: string
): value is (typeof UHP_ATTACHMENT_MIME_TYPES)[number] {
  return (UHP_ATTACHMENT_MIME_TYPES as ReadonlyArray<string>).includes(value);
}

export type UhpOutreachActivityRow = {
  client_id: string | null;
  occurred_at?: string | null;
  title?: string | null;
  direction: string | null;
  reply_received: boolean;
  prospect_outcome: string | null;
  appointment_type: string | null;
  /** Marks the synthetic row produced from uhp_clients.replied_at. */
  manual_reply?: boolean;
  /** Marks the synthetic row produced from uhp_clients.called_at. */
  manual_call?: boolean;
  /** The client's current state, embedded by fetchUhpOutreachRows. */
  client?: { interest_state: string; replied: boolean; source_name?: string | null } | null;
};

/** Replies belong to the period in which the client was reached, even if received later. */
export function summarizeUhpOutreachCohort(
  periodRows: Array<UhpOutreachActivityRow>,
  laterRows: Array<UhpOutreachActivityRow> = []
) {
  const firstOutreach = new Map<string, number>();
  let outreachAttempts = 0;
  for (const row of periodRows) {
    if (row.direction !== 'outbound') continue;
    outreachAttempts += 1;
    if (!row.client_id) continue;
    const occurredAt = row.occurred_at ? Date.parse(row.occurred_at) : Number.NEGATIVE_INFINITY;
    firstOutreach.set(
      row.client_id,
      Math.min(firstOutreach.get(row.client_id) ?? Number.POSITIVE_INFINITY, occurredAt)
    );
  }

  const repliedClientIds = new Set<string>();
  const activityReplyClientIds = new Set<string>();
  const laterOutreach = new Map<string, number>();
  for (const row of laterRows) {
    if (row.direction !== 'outbound' || !row.client_id || !row.occurred_at) continue;
    laterOutreach.set(
      row.client_id,
      Math.min(
        laterOutreach.get(row.client_id) ?? Number.POSITIVE_INFINITY,
        Date.parse(row.occurred_at)
      )
    );
  }
  for (const row of [...periodRows, ...laterRows]) {
    if (!row.client_id || !(row.reply_received || row.direction === 'inbound')) continue;
    const outreachAt = firstOutreach.get(row.client_id);
    if (outreachAt === undefined) continue;
    const replyAt = row.occurred_at ? Date.parse(row.occurred_at) : Number.POSITIVE_INFINITY;
    if (replyAt < outreachAt) continue;
    // A later follow-up starts a newer cohort; do not credit one reply to both periods.
    if (replyAt >= (laterOutreach.get(row.client_id) ?? Number.POSITIVE_INFINITY)) continue;
    repliedClientIds.add(row.client_id);
    if (!row.manual_reply) activityReplyClientIds.add(row.client_id);
  }

  const clientsReachedOut = firstOutreach.size;
  const replies = repliedClientIds.size;
  return {
    outreachAttempts,
    clientsReachedOut,
    replies,
    repliedAfterOutreach: replies,
    reachedOutClientIds: [...firstOutreach.keys()],
    repliedClientIds: [...repliedClientIds],
    activityReplyClientIds: [...activityReplyClientIds],
    responseRate: clientsReachedOut ? Math.round((replies / clientsReachedOut) * 1000) / 10 : 0,
  };
}

export type UhpOutreachSummary = {
  clientsReachedOut: number;
  outreachAttempts: number;
  clientsReplied: number;
  repliedAfterOutreach: number;
  responseRate: number;
  interested: number;
  declined: number;
  noResponse: number;
  wellnessEvaluationForms: number;
  wellnessEvaluationCalls: number;
  wellnessEvaluationsScheduled: number;
  callsScheduled: number;
  newClients: number;
};

/**
 * People-based summary: each client counts once regardless of how many messages were logged.
 *
 * - Manual Replied toggles are supplied as timestamp-filtered synthetic reply rows. The current
 *   client boolean must not make an older reply leak into the selected period.
 * - Interested / declined count clients whose outcome was recorded in the period and is still
 *   their current interest, so a client who changed their mind is counted once, as they stand.
 */
export function summarizeUhpOutreach(
  rows: Array<UhpOutreachActivityRow>,
  newClients: number
): UhpOutreachSummary {
  const clientsWhere = (predicate: (row: UhpOutreachActivityRow) => boolean) =>
    new Set(rows.filter((row) => row.client_id && predicate(row)).map((row) => row.client_id));
  const reachedOut = clientsWhere((row) => row.direction === 'outbound');
  const replied = clientsWhere((row) => row.reply_received || row.direction === 'inbound');
  const outcomeStillCurrent = (row: UhpOutreachActivityRow, outcome: 'interested' | 'declined') =>
    row.prospect_outcome === outcome && (!row.client || row.client.interest_state === outcome);
  const declined = clientsWhere((row) => outcomeStillCurrent(row, 'declined'));
  const repliedAfterOutreach = [...reachedOut].filter((id) => replied.has(id)).length;
  const noResponse = [...reachedOut].filter((id) => !(replied.has(id) || declined.has(id))).length;
  const isWellnessEvaluationForm = (row: UhpOutreachActivityRow) =>
    row.title === 'Status changed to WE form Filled' ||
    row.title?.startsWith('Status changed to WE form Filled; ') === true;
  const wellnessEvaluationForms = clientsWhere(isWellnessEvaluationForm).size;
  const wellnessEvaluationCalls = rows.filter(
    (row) => row.appointment_type === 'wellness_evaluation'
  ).length;

  return {
    clientsReachedOut: reachedOut.size,
    outreachAttempts: rows.filter((row) => row.direction === 'outbound').length,
    clientsReplied: replied.size,
    repliedAfterOutreach,
    responseRate: reachedOut.size
      ? Math.round((repliedAfterOutreach / reachedOut.size) * 1000) / 10
      : 0,
    interested: clientsWhere((row) => outcomeStillCurrent(row, 'interested')).size,
    declined: declined.size,
    noResponse,
    wellnessEvaluationForms,
    wellnessEvaluationCalls,
    // A completed WE form is logged as a status-change activity, not as an appointment.
    // Count the client once when both that milestone and an appointment were logged.
    wellnessEvaluationsScheduled: clientsWhere(
      (row) => row.appointment_type === 'wellness_evaluation' || isWellnessEvaluationForm(row)
    ).size,
    callsScheduled: clientsWhere((row) => row.appointment_type === 'call').size,
    newClients,
  };
}

export type UhpReplyMetrics = {
  replies: number;
  responseRate: number;
  clientsReachedOut: number;
  repliedAfterOutreach: number;
  reachedOutClientIds: Array<string>;
  repliedClientIds: Array<string>;
  activityReplyClientIds: Array<string>;
};

/** Apply the deterministic card delta while the Replied PATCH is in flight. */
export function updateUhpReplyMetrics<T extends UhpReplyMetrics>(
  metrics: T,
  clientId: string,
  replied: boolean
): T {
  const alreadyReplied = metrics.repliedClientIds.includes(clientId);
  const hasActivityReply = metrics.activityReplyClientIds.includes(clientId);
  const reachedOut = metrics.reachedOutClientIds.includes(clientId);
  const shouldCountAsReplied = reachedOut && (replied || hasActivityReply);
  const delta = Number(shouldCountAsReplied) - Number(alreadyReplied);
  const repliedAfterOutreach = reachedOut
    ? Math.min(metrics.clientsReachedOut, Math.max(0, metrics.repliedAfterOutreach + delta))
    : metrics.repliedAfterOutreach;

  return {
    ...metrics,
    replies: Math.max(0, metrics.replies + delta),
    repliedClientIds: shouldCountAsReplied
      ? Array.from(new Set([...metrics.repliedClientIds, clientId]))
      : metrics.repliedClientIds.filter((id) => id !== clientId),
    repliedAfterOutreach,
    responseRate: metrics.clientsReachedOut
      ? Math.round((repliedAfterOutreach / metrics.clientsReachedOut) * 1000) / 10
      : 0,
  };
}

export const UHP_ACTIVITY_TYPE_VALUES = [
  'Task',
  'Interaction',
  'Discovery Call',
  'WE Presentation',
  'Catch up Call',
] as const;

/** Appointment pre-selected when logging these activity types; the user can still change it. */
export const UHP_ACTIVITY_APPOINTMENT_TYPES: Partial<
  Record<(typeof UHP_ACTIVITY_TYPE_VALUES)[number], 'wellness_evaluation' | 'call'>
> = {
  'WE Presentation': 'wellness_evaluation',
  'Discovery Call': 'call',
  'Catch up Call': 'call',
};

export const UHP_VP_CATEGORY_VALUES = [
  'personal',
  'repeat_customer',
  'new_client',
  'old_client',
  'distributor',
] as const;
export type UhpVpCategory = (typeof UHP_VP_CATEGORY_VALUES)[number];

export const UHP_VP_CATEGORY_LABELS: Record<UhpVpCategory, string> = {
  personal: 'ROOF / Personal',
  repeat_customer: 'Repeat Customers',
  new_client: 'New Clients',
  old_client: 'Old Clients',
  distributor: 'Distributor',
};

export const UHP_REMINDER_TYPES = [
  'ten_customer_form',
  'checks_deposits',
  'ro_group_report',
] as const;
export type UhpReminderType = (typeof UHP_REMINDER_TYPES)[number];

export const UHP_REMINDER_LABELS: Record<UhpReminderType, string> = {
  ten_customer_form: '10-customer form',
  checks_deposits: 'Checks and deposits',
  ro_group_report: 'RO group report',
};
