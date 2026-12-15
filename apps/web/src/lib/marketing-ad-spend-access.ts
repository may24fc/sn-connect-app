import { z } from 'zod';

/** Platform codes the billing CSV import accepts in its `platform` column. */
export const AD_SPEND_CSV_PLATFORM_CODES = [
  'meta',
  'google',
  'email',
  'seo',
  'linkedin',
  'tiktok',
] as const;

export type AdSpendCsvPlatformCode = (typeof AD_SPEND_CSV_PLATFORM_CODES)[number];

export function isAdSpendCsvPlatformCode(code: string): code is AdSpendCsvPlatformCode {
  return (AD_SPEND_CSV_PLATFORM_CODES as ReadonlyArray<string>).includes(code);
}

/** Invoice link rule shared by manual entry and CSV import: an http(s) URL, at most 500 chars. */
export const adSpendInvoiceUrlSchema = z
  .string()
  .trim()
  .max(500, 'Invoice link is too long')
  .url('Invoice link must be a valid URL')
  .refine(
    (value) => /^https?:\/\//i.test(value),
    'Invoice link must start with http:// or https://'
  );

type GrantRow = {
  platform_id: string | null;
  can_view_overview?: boolean | null;
  can_submit?: boolean | null;
};

/**
 * Reduces a user's active (non-deleted) grant rows to platform-id sets. A platform counts
 * when at least one active row grants the flag, so duplicate rows never matter.
 */
export function summarizeAdSpendGrants(rows: ReadonlyArray<GrantRow>): {
  viewPlatformIds: Set<string>;
  submitPlatformIds: Set<string>;
} {
  const viewPlatformIds = new Set<string>();
  const submitPlatformIds = new Set<string>();
  for (const row of rows) {
    if (!row.platform_id) continue;
    if (row.can_view_overview === true) viewPlatformIds.add(row.platform_id);
    if (row.can_submit === true) submitPlatformIds.add(row.platform_id);
  }
  return { viewPlatformIds, submitPlatformIds };
}

/**
 * Message shown when a user lacks submit access for one or more Ad Spend platforms.
 * Shared by the API routes and the dashboard so both say the same thing.
 */
export function adSpendNoSubmitAccessMessage(platformNames: ReadonlyArray<string>): string {
  const names = [...new Set(platformNames)];
  const label =
    names.length <= 1
      ? (names[0] ?? 'these')
      : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
  return `You don't have access to add ${label} entries. Ask an admin to grant access.`;
}
