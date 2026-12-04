/**
 * Firm service invoice lifecycle bodies (T-368). Service invoices are practice-side records:
 * send, mark-paid and void take no money from the caller (mark-paid settles the stored total).
 */
import { z } from "zod";

/** POST /api/firm/service-invoices/:id/send and /mark-paid: no body fields. */
export const serviceInvoiceActionSchema = z.object({}).strict();

/** POST /api/firm/service-invoices/:id/void: an optional reason, kept in the audit log. */
export const serviceInvoiceVoidSchema = z
  .object({ reason: z.string().trim().min(1).max(500).optional() })
  .strict();
