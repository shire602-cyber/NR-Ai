import { z } from "zod";

/** T-746: link a needs_link e-invoice to the provider's own document id. */
export const linkEInvoiceBody = z
  .object({
    providerMessageId: z.string().trim().min(1).max(200),
  })
  .strict();

/** T-746: the operator confirmed the provider does not hold the document, so it may be resent. */
export const releaseEInvoiceBody = z
  .object({
    confirmNotHeld: z.literal(true),
  })
  .strict();

export type LinkEInvoiceBody = z.infer<typeof linkEInvoiceBody>;
export type ReleaseEInvoiceBody = z.infer<typeof releaseEInvoiceBody>;
