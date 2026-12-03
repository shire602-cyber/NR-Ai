/** Firm growth-opportunity update contract (NR firm revenue ops). Nothing here sends a message. */
import { z } from "zod";

export const updateGrowthOpportunitySchema = z.object({
  status: z.enum(["open", "accepted", "snoozed", "dismissed", "completed"]).optional(),
  ownerUserId: z.string().guid().nullable().optional(),
  snoozedUntil: z.string().datetime().nullable().optional(),
  resolutionNote: z.string().trim().max(2000).nullable().optional(),
  note: z.string().trim().max(4000).nullable().optional(),
  actionType: z
    .enum(["accept", "assign", "snooze", "dismiss", "complete", "note", "script", "reopen"])
    .optional(),
});

export type UpdateGrowthOpportunityInput = z.infer<typeof updateGrowthOpportunitySchema>;
