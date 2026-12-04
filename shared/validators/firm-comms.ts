/** Firm communications request bodies (T-371). companyId is accepted: the route access-checks it. */
import { z } from "zod";

export const firmSendEmailBody = z
  .object({
    companyId: z.string().guid(),
    recipientEmail: z.string().email(),
    subject: z.string().min(1).optional(),
    body: z.string().min(1).optional(),
    templateType: z
      .enum(["vat_reminder", "invoice", "document_request", "payment_confirmation", "custom"])
      .optional(),
    templateId: z.string().guid().optional(),
    invoiceId: z.string().guid().optional(),
  })
  .refine((d) => (d.subject && d.body) || d.templateId, {
    message: "Provide subject+body or a templateId",
  });
