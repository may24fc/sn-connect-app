import { z } from 'zod';

const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const nonEmptyTrimmedStringSchema = z.string().trim().min(1);
const dailyLogListItemSchema = nonEmptyTrimmedStringSchema.max(1000);
const stringListSchema = z.array(dailyLogListItemSchema).max(20);

export const dailyLogProjectEntrySchema = z.object({
  id: z.string().uuid().optional(),
  projectFocus: nonEmptyTrimmedStringSchema.max(500),
  challenge: nonEmptyTrimmedStringSchema.max(3000),
  actionTaken: nonEmptyTrimmedStringSchema.max(3000),
  outcome: nonEmptyTrimmedStringSchema.max(3000),
});

export const dailyLogAttachmentSchema = z.object({
  id: z.string().uuid(),
  fileName: nonEmptyTrimmedStringSchema.max(255),
  filePath: nonEmptyTrimmedStringSchema.max(1000),
  fileSize: z.coerce.number().int().min(0),
  mimeType: nonEmptyTrimmedStringSchema.max(100),
  signedUrl: z.string().url().max(2048).nullable().optional(),
});

export const dailyLogAttachmentPersistedSchema = dailyLogAttachmentSchema.omit({ signedUrl: true });

export const internshipStatusSchema = z.enum(['active', 'completed', 'terminated', 'converted']);

export const internshipFiltersSchema = z.object({
  search: z.string().trim().min(1).max(200).optional(),
  status: internshipStatusSchema.optional(),
  school: z.string().trim().min(1).max(200).optional(),
  supervisorId: z.string().uuid().optional(),
  employeeId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
});

export const createInternshipSchema = z.object({
  employeeId: z.string().uuid(),
  startDate: isoDateSchema,
  endDate: isoDateSchema,
  requiredHours: z.coerce.number().int().min(1).max(20000).default(480),
  completedHours: z.coerce.number().min(0).max(20000).default(0),
  status: internshipStatusSchema.default('active'),
  supervisorId: z.string().uuid().nullable().optional(),
  department: z.string().trim().min(1).max(150),
  school: z.string().trim().min(1).max(200).nullable().optional(),
  program: z.string().trim().min(1).max(200).nullable().optional(),
});

export const updateInternshipSchema = createInternshipSchema
  .omit({ employeeId: true })
  .partial()
  .extend({
    /** Department picked from the departments list; also syncs the associate's placement. */
    departmentId: z.string().uuid().optional(),
  })
  .refine((payload) => Object.keys(payload).length > 0, {
    message: 'At least one field is required',
  });

export const internshipActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('end_internship'),
  }),
  z.object({
    action: z.literal('hire_as_employee'),
  }),
]);

export const internDailyLogStatusSchema = z.enum(['draft', 'submitted']);

/** External proof links: http(s) only, the only links the daily log views open. */
const dailyLogLinkSchema = z
  .string()
  .trim()
  .url()
  .max(2048)
  .refine((value) => /^https?:\/\//i.test(value), { message: 'Use an http(s) link' });

export const createInternDailyLogSchema = z.object({
  logDate: isoDateSchema,
  hoursWorked: z.coerce.number().min(0.25).max(24),
  projectEntries: z.array(dailyLogProjectEntrySchema).min(1).max(20),
  blockers: stringListSchema.optional(),
  nextSteps: stringListSchema.optional(),
  attachmentLinks: z.array(dailyLogLinkSchema).max(20).optional(),
  retainedAttachments: z.array(dailyLogAttachmentPersistedSchema).optional(),
  status: internDailyLogStatusSchema.default('submitted'),
});

/** Schema for interns editing their own daily logs, including submitted corrections. */
export const updateInternDraftLogSchema = z.object({
  logId: z.string().uuid(),
  logDate: isoDateSchema.optional(),
  hoursWorked: z.coerce.number().min(0.25).max(24).optional(),
  projectEntries: z.array(dailyLogProjectEntrySchema).min(1).max(20).optional(),
  blockers: stringListSchema.optional(),
  nextSteps: stringListSchema.optional(),
  attachmentLinks: z.array(dailyLogLinkSchema).max(20).optional(),
  retainedAttachments: z.array(dailyLogAttachmentPersistedSchema).optional(),
  status: internDailyLogStatusSchema.optional(),
});

export const updateInternDailyLogSchema = z
  .object({
    logId: z.string().uuid(),
    supervisorNotes: z.string().trim().max(5000).nullable().optional(),
    isApproved: z.boolean().optional(),
  })
  .refine((payload) => payload.supervisorNotes !== undefined || payload.isApproved !== undefined, {
    message: 'At least one field is required',
  });

export type InternshipFiltersInput = z.infer<typeof internshipFiltersSchema>;
export type CreateInternshipInput = z.infer<typeof createInternshipSchema>;
export type UpdateInternshipInput = z.infer<typeof updateInternshipSchema>;
export type InternshipActionInput = z.infer<typeof internshipActionSchema>;
export type CreateInternDailyLogInput = z.infer<typeof createInternDailyLogSchema>;
export type UpdateInternDailyLogInput = z.infer<typeof updateInternDailyLogSchema>;

/**
 * Schema for associate self-initialization.
 * Validates the payload sent by an associate to create their own internship record.
 */
export const initializeInternshipSchema = z.object({
  startDate: isoDateSchema,
  endDate: isoDateSchema,
  department: z.string().trim().min(1, 'Department is required').max(150),
  school: z.string().trim().min(1, 'School is required').max(200),
  program: z.string().trim().min(1, 'Program is required').max(200),
  requiredHours: z.coerce.number().int().min(1).max(20000).default(480),
});

export type InitializeInternshipInput = z.infer<typeof initializeInternshipSchema>;
