/**
 * T-359: client mirror of `assertNoDeliveredEInvoice` (server/services/einvoice/store.ts). The
 * server refuses to void a document the e-invoicing ASP already holds (409
 * EINVOICE_VOID_REQUIRES_CREDIT_NOTE); the UI disables Void for the same cases so the user is
 * pointed at a credit note up front. The server stays the authority.
 */
export interface AspHeldInput {
  /** invoices.einvoice_status of the document row. */
  einvoiceStatus?: string | null;
  /** invoices.einvoice_provider_message_id of the document row. */
  einvoiceProviderMessageId?: string | null;
  /** The e-invoice document evidence row (compliance endpoint), when loaded. */
  doc?: {
    status?: string | null;
    providerMessageId?: string | null;
    deliveryStatus?: string | null;
    reportingStatus?: string | null;
  } | null;
}

const ASP_HELD_STATUSES: ReadonlySet<string> = new Set(["submitted", "accepted", "cleared"]);

export function isAspHeld(input: AspHeldInput | null | undefined): boolean {
  if (!input) return false;
  const { doc } = input;
  const cancelled = input.einvoiceStatus === "cancelled" || doc?.status === "cancelled";
  const hasProviderId = !!(input.einvoiceProviderMessageId || doc?.providerMessageId);
  return (
    ASP_HELD_STATUSES.has(input.einvoiceStatus ?? "") ||
    ASP_HELD_STATUSES.has(doc?.status ?? "") ||
    doc?.deliveryStatus === "delivered" ||
    doc?.reportingStatus === "reported" ||
    (hasProviderId && !cancelled)
  );
}
