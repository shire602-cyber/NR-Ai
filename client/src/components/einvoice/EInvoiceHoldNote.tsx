/** T-1103: why a credit or debit note is held, with the invoice it waits for linked. */
import { Link } from "wouter";
import { useTranslation } from "@/lib/i18n";
import { holdParts, type EInvoiceHold } from "./einvoice-meta";

export function EInvoiceHoldNote({ hold }: { hold: EInvoiceHold }) {
  const { t } = useTranslation();
  const parts = holdParts(t, hold);
  return (
    <p
      className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-small"
      data-testid="einvoice-held"
    >
      <strong>{t["einvoicing.held"]}</strong> {parts.before}{" "}
      <Link href={`/invoices/${hold.invoiceId}`} className="text-accent underline">
        {hold.invoiceNumber}
      </Link>{" "}
      {parts.after}
    </p>
  );
}
