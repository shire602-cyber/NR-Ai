/**
 * Document-chasing write contracts (firm-only /firm/document-chasing, T-509).
 * Used with strictBody on the document-requirements and document-chases routes.
 */
import { z } from "zod";
import { DOCUMENT_TYPES } from "../schema-values";
import { CHASE_CHANNELS, CHASE_LEVELS, REQUIREMENT_STATUSES } from "../schema/firm-automation";

const documentTypeSchema = z.enum(DOCUMENT_TYPES);
const requirementStatusSchema = z.enum(REQUIREMENT_STATUSES);
const chaseChannelSchema = z.enum(CHASE_CHANNELS);
const chaseLevelSchema = z.enum(CHASE_LEVELS);

const dueDateSchema = z
  .string()
  .datetime()
  .or(z.string().regex(/^\d{4}-\d{2}-\d{2}/));

/** POST /api/companies/:companyId/document-requirements */
export const createRequirementBodySchema = z.object({
  documentType: documentTypeSchema,
  description: z.string().max(500).optional().nullable(),
  dueDate: dueDateSchema,
  isRecurring: z.boolean().optional().default(false),
  recurringIntervalDays: z.number().int().positive().max(3650).optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
});
export type CreateRequirementBody = z.output<typeof createRequirementBodySchema>;

/** PATCH /api/companies/:companyId/document-requirements/:id (status is a client-set workflow field here). */
export const updateRequirementBodySchema = z.object({
  documentType: documentTypeSchema.optional(),
  description: z.string().max(500).nullable().optional(),
  dueDate: dueDateSchema.optional(),
  isRecurring: z.boolean().optional(),
  recurringIntervalDays: z.number().int().positive().max(3650).nullable().optional(),
  status: requirementStatusSchema.optional(),
  notes: z.string().max(2000).nullable().optional(),
});
export type UpdateRequirementBody = z.output<typeof updateRequirementBodySchema>;

/** POST /api/companies/:companyId/document-chases/send/:requirementId */
export const sendChaseBodySchema = z.object({
  channel: chaseChannelSchema.optional().default("whatsapp"),
  recipientPhone: z.string().max(40).nullable().optional(),
  recipientEmail: z.string().email().max(200).nullable().optional(),
  overrideMessage: z.string().max(5000).optional(),
  overrideLevel: chaseLevelSchema.optional(),
});
export type SendChaseBody = z.output<typeof sendChaseBodySchema>;

/** POST /api/companies/:companyId/document-chases/bulk-send takes no fields. */
export const bulkChaseBodySchema = z.object({});
