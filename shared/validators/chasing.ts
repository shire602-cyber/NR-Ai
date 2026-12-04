/**
 * Payment-chasing write contracts shared by the route and its callers (T-455).
 */
import { z } from "zod";

/** PATCH /api/chasing/invoice/:invoiceId/do-not-chase */
export const doNotChaseBodySchema = z.object({
  doNotChase: z.boolean(),
});
export type DoNotChaseBody = z.output<typeof doNotChaseBodySchema>;
