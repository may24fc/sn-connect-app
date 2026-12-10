import {
  UHP_ACTIVITY_TYPE_VALUES,
  UHP_CLIENT_STATUS_VALUES,
  UHP_CLIENT_TYPE_VALUES,
  UHP_MODULE_VALUES,
  UHP_REMINDER_TYPES,
  UHP_VP_CATEGORY_VALUES,
} from '@/lib/uhp';
import { UHP_IMPORT_DEFAULT_SOURCE, UHP_IMPORT_MAX_ROWS } from '@/lib/uhp-import';
import { z } from 'zod';

const optionalText = z.string().trim().min(1).max(300).nullable().optional();
const optionalLongText = z.string().trim().min(1).max(5000).nullable().optional();
const optionalUrl = z.string().trim().url().max(2048).nullable().optional();
const optionalDate = z.string().date().nullable().optional();
// Rendered as a clickable link, so only web URLs are accepted.
const optionalWebUrl = z
  .string()
  .trim()
  .url()
  .max(2048)
  .refine((value) => /^https?:\/\//i.test(value), 'Link must start with http:// or https://')
  .nullable()
  .optional();

export const uhpAccessGrantSchema = z.object({
  userId: z.string().uuid(),
  module: z.enum(UHP_MODULE_VALUES),
});

export const uhpClientSchema = z.object({
  name: z.string().trim().min(1).max(300),
  status: z.enum(UHP_CLIENT_STATUS_VALUES).default('Prospect'),
  clientType: z.enum(UHP_CLIENT_TYPE_VALUES).nullable().optional(),
  interestState: z.enum(['unknown', 'interested', 'declined']).default('unknown'),
  replied: z.boolean().default(false),
  called: z.boolean().default(false),
  weForm: z.boolean().default(false),
  weCall: z.boolean().default(false),
  leadOwner: optionalText,
  sourceName: optionalText,
  sourceUrl: optionalWebUrl,
  email: z.string().trim().email().max(320).nullable().optional(),
  phone: z.string().trim().min(1).max(30).nullable().optional(),
  alternatePhone: z.string().trim().min(1).max(30).nullable().optional(),
  instagramUrl: optionalUrl,
  website: z.string().trim().min(1).max(2048).nullable().optional(),
  jobTitle: optionalText,
  officeAddress: optionalText,
  chatgptUrl: optionalUrl,
  dueDate: optionalDate,
});
export const uhpClientUpdateSchema = uhpClientSchema.partial();
export const uhpClientCreateSchema = uhpClientSchema.extend({
  allowDuplicate: z.boolean().default(false),
  logInitialOutreach: z.boolean().default(false),
  outreachChannel: optionalText,
});

const importClientKey = z.string().trim().min(1).max(64);

function uniqueClientKeys(rows: ReadonlyArray<{ clientKey: string }>): boolean {
  return new Set(rows.map((row) => row.clientKey)).size === rows.length;
}

const uniqueClientKeysMessage = { message: 'Row keys must be unique' };

// OCR and spreadsheet output may be imperfect, so the check accepts any email-like text.
export const uhpClientImportCheckSchema = z.object({
  rows: z
    .array(
      z.object({
        clientKey: importClientKey,
        name: z.string().trim().min(1).max(300),
        email: z.string().trim().max(320).nullable().optional(),
        phone: z.string().trim().max(30).nullable().optional(),
      })
    )
    .min(1)
    .max(UHP_IMPORT_MAX_ROWS)
    .refine(uniqueClientKeys, uniqueClientKeysMessage),
});

/**
 * The relaxed email check for an import row the user approved: some real addresses fail the
 * strict `.email()` rule, and CSV or OCR text is rarely perfect. Still bounded: 3-320
 * characters, printable ASCII only (0x21-0x7E, which rules out whitespace, every Unicode
 * control, bidi and look-alike character, so nothing can fold into an ASCII duplicate-match
 * key), none of `<>"'`, and exactly one `@` with text on both sides. It is a safety net for
 * text the user has looked at, never a validity claim.
 */
export function isRelaxedUhpEmail(value: string): boolean {
  const email = value.trim();
  if (email.length < 3 || email.length > 320) return false;
  if (!/^[\x21-\x7e]+$/.test(email) || /[<>"']/.test(email)) return false;
  const parts = email.split('@');
  return parts.length === 2 && Boolean(parts[0]) && Boolean(parts[1]);
}

const uhpClientImportRowSchema = z
  .object({
    clientKey: importClientKey,
    action: z.enum(['create', 'update', 'skip']),
    targetClientId: z.string().uuid().optional(),
    confirmNameMatch: z.boolean().default(false),
    name: uhpClientSchema.shape.name,
    // Format is checked in `superRefine`, because it depends on `emailApproved`.
    email: z.string().trim().max(320).nullable().optional(),
    /** The user kept an email the strict check flags; the relaxed check applies instead. */
    emailApproved: z.boolean().optional(),
    phone: uhpClientSchema.shape.phone,
  })
  .superRefine((row, ctx) => {
    if (row.email !== null && row.email !== undefined) {
      const valid = row.emailApproved
        ? isRelaxedUhpEmail(row.email)
        : uhpClientSchema.shape.email.safeParse(row.email).success;
      if (!valid) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['email'], message: 'Invalid email' });
      }
    }
    if (row.action === 'update' && !row.targetClientId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetClientId'],
        message: 'Choose the client to update',
      });
    }
    if (row.action !== 'update' && row.targetClientId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetClientId'],
        message: 'Only update rows can name a client to update',
      });
    }
  });

export const uhpClientImportSchema = z.object({
  batchId: z.string().uuid(),
  importSource: z.enum(['screenshot', 'spreadsheet']),
  defaults: z
    .object({
      status: z.enum(UHP_CLIENT_STATUS_VALUES).default('Prospect'),
      clientType: z.enum(UHP_CLIENT_TYPE_VALUES).nullable().default(null),
      leadOwner: optionalText.default(null),
      sourceName: optionalText.default(UHP_IMPORT_DEFAULT_SOURCE),
      logInitialOutreach: z.boolean().default(true),
    })
    .default({}),
  rows: z
    .array(uhpClientImportRowSchema)
    .min(1)
    .max(UHP_IMPORT_MAX_ROWS)
    .refine(uniqueClientKeys, uniqueClientKeysMessage),
});
export type UhpClientImportInput = z.infer<typeof uhpClientImportSchema>;

export const uhpClientActivitySchema = z.object({
  activityType: z.enum(UHP_ACTIVITY_TYPE_VALUES).default('Interaction'),
  direction: z.enum(['inbound', 'outbound']).nullable().optional(),
  channel: optionalText,
  title: z.string().trim().min(1).max(300),
  notes: optionalLongText,
  status: z.enum(['To Do', 'Complete']).default('Complete'),
  occurredAt: z.string().datetime().optional(),
  followUpAt: z.string().datetime().nullable().optional(),
  replyReceived: z.boolean().default(false),
  prospectOutcome: z.enum(['interested', 'declined']).nullable().optional(),
  appointmentType: z.enum(['wellness_evaluation', 'call']).nullable().optional(),
  appointmentAt: z.string().datetime().nullable().optional(),
});

export const uhpClientNoteSchema = z.object({
  title: z.string().trim().min(1).max(300),
  body: optionalLongText,
});

export const uhpReminderRunSchema = z.object({
  reminderType: z.enum(UHP_REMINDER_TYPES),
  deadlineDate: optionalDate,
  scheduledFor: z.string().datetime(),
  destinationKey: z.string().trim().min(1).max(200),
  idempotencyKey: z.string().trim().min(1).max(300),
  status: z.enum(['pending', 'sent', 'failed', 'skipped']),
  n8nExecutionId: optionalText,
  telegramMessageId: optionalText,
  errorMessage: optionalLongText,
  metadata: z.record(z.unknown()).default({}),
  sentAt: z.string().datetime().nullable().optional(),
});

export const uhpVpEntrySchema = z.object({
  reportingMonth: z.string().date(),
  category: z.enum(UHP_VP_CATEGORY_VALUES),
  orderId: optionalText,
  memberId: optionalText,
  memberName: z.string().trim().min(1).max(300),
  memberLevel: optionalText,
  discountPercent: z.number().min(0).max(100).nullable().optional(),
  orderDate: z.string().date(),
  paymentStatus: optionalText,
  handlerName: optionalText,
  volumePoints: z.number().finite().min(0),
  amount: z.number().finite().nullable().optional(),
  currency: optionalText,
  originalAmountText: optionalText,
});
export const uhpVpEntryUpdateSchema = uhpVpEntrySchema.partial();

export const uhpVpTargetsSchema = z.object({
  scope: z.enum(['month', 'standards']).default('month'),
  reportingMonth: z.string().date(),
  targets: z
    .array(
      z.object({
        category: z.enum(UHP_VP_CATEGORY_VALUES),
        targetVp: z.number().finite().min(0).max(9999999999.99),
        forecastVp: z.number().finite().min(0).max(9999999999.99),
      })
    )
    .min(1)
    .max(UHP_VP_CATEGORY_VALUES.length)
    .refine((rows) => new Set(rows.map((row) => row.category)).size === rows.length, {
      message: 'Categories must be unique',
    }),
});

export const uhpVpTargetResetSchema = z.object({
  reportingMonth: z.string().date(),
});

export const uhpMetricsQuerySchema = z
  .object({
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
  })
  .refine(({ from, to }) => new Date(from) <= new Date(to), 'from must not be after to');

export const uhpOutreachDigestRunSchema = z.object({
  intervalStartedAt: z.string().datetime(),
  intervalEndedAt: z.string().datetime(),
  destinationKey: z.string().trim().min(1).max(200),
  idempotencyKey: z.string().trim().min(1).max(300),
  status: z.enum(['pending', 'sent', 'failed', 'skipped']),
  summary: z.record(z.unknown()),
  n8nExecutionId: optionalText,
  telegramMessageId: optionalText,
  errorMessage: optionalLongText,
  sentAt: z.string().datetime().nullable().optional(),
});

export const uhpVpDigestRunSchema = z.object({
  intervalStartedAt: z.string().datetime(),
  intervalEndedAt: z.string().datetime(),
  reportingMonth: z.string().date(),
  destinationKey: z.string().trim().min(1).max(200),
  idempotencyKey: z.string().trim().min(1).max(300),
  status: z.enum(['pending', 'sent', 'failed', 'skipped']),
  summary: z.record(z.unknown()),
  n8nExecutionId: optionalText,
  telegramMessageId: optionalText,
  errorMessage: optionalLongText,
  sentAt: z.string().datetime().nullable().optional(),
});
