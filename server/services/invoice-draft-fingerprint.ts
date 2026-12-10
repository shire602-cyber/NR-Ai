/**
 * A fingerprint of everything an editor can change in a draft invoice: the header fields and the
 * lines in stored order. Two screens (or people) that opened the same draft hold the same
 * fingerprint until one of them saves; a save sent with a stale fingerprint is refused (409
 * DRAFT_CHANGED) instead of silently replacing the other save.
 *
 * Only values an editor writes are hashed, canonically (money as integer fils, rates and
 * quantities as plain numbers, dates as calendar days, null/empty/whitespace as null). Values the
 * server derives on its own (number, status, totals, discount amounts, net amounts, e-invoice
 * state, base-currency amount, reminders) are left out so nobody is refused for a change they
 * could not have seen. There is no migration: the hash is recomputed from the stored rows.
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { invoiceLines, type Invoice, type InvoiceLine } from "../../shared/schema";
import { toFils } from "../../shared/money";
import type { LedgerTx } from "../ledger";

const text = (v: string | null | undefined): string | null => {
  const t = (v ?? "").trim();
  return t ? t : null;
};
const day = (v: Date | string | null | undefined): string | null =>
  v ? (v instanceof Date ? v : new Date(v)).toISOString().slice(0, 10) : null;
const num = (v: number | string | null | undefined): string | null =>
  v === null || v === undefined || v === "" ? null : String(Number(Number(v).toFixed(6)));
const fils = (v: number | string | null | undefined): number | null =>
  v === null || v === undefined ? null : toFils(v, { rounding: "halfUp" });

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** Pure: the fingerprint of a draft from its stored header row and its lines. */
export function draftFingerprint(header: Invoice, lines: readonly InvoiceLine[]): string {
  const canonical = {
    v: 1,
    h: [
      text(header.customerName),
      text(header.customerTrn),
      text(header.customerAddress),
      header.contactId ?? null,
      day(header.date),
      day(header.dueDate),
      day(header.supplyDate),
      text(header.paymentTerms),
      text(header.currency),
      num(header.exchangeRate),
      !!header.reverseCharge,
      text(header.placeOfSupplyEmirate),
      text(header.discountType),
      num(header.discountValue),
      text(header.notes),
      header.templateId ?? null,
      text(header.documentLanguage),
    ],
    // Lines have no order column: hash each, then sort the hashes (duplicates kept), so a read
    // that returns the same lines in another order gives the same fingerprint.
    l: lines
      .map((l) =>
        sha([
          text(l.description),
          num(l.quantity),
          fils(l.unitPrice),
          num(l.vatRate),
          text(l.vatSupplyType),
          text(l.discountType),
          num(l.discountValue),
          l.productId ?? null,
          l.costCenterId ?? null,
          l.revenueAccountId ?? null,
          !!l.marginScheme,
          l.marginScheme ? fils(l.marginPurchaseCost) : null,
        ])
      )
      .sort(),
  };
  return sha(canonical);
}

/** The fingerprint of the stored draft, read through `tx` (call it under the invoice row lock). */
export async function loadDraftFingerprint(
  tx: Pick<LedgerTx, "select">,
  header: Invoice
): Promise<string> {
  const lines = await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, header.id));
  return draftFingerprint(header, lines);
}

/** The fingerprint to return with a draft read; null for an issued invoice (it has no editor). */
export function fingerprintFor(header: Invoice, lines: readonly InvoiceLine[]): string | null {
  return header.status === "draft" ? draftFingerprint(header, lines) : null;
}
