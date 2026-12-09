/**
 * E3 (J2-r3): whether a company can recover input VAT. A company that is not VAT registered
 * (taxRegistrationType "Non-registered") pays supplier VAT as part of the cost of what it buys:
 * nothing is debited to Input VAT 1050 and nothing reaches a VAT 201 return. Rule in
 * shared/vat-registration.ts; this reads the company row.
 */
import { sql } from "drizzle-orm";
import { type LedgerTx } from "../ledger";
import { rowsOf } from "../ledger/tx";
import { pool } from "../db";
import { isVatRegistered } from "../../shared/vat-registration";

export async function companyIsVatRegistered(companyId: string, tx?: LedgerTx): Promise<boolean> {
  return (await loadVatRegistration(companyId, tx)).registered;
}

export async function loadVatRegistration(
  companyId: string,
  tx?: LedgerTx
): Promise<{ registered: boolean; registrationDate: string | null }> {
  // The registration instant is read as its UAE calendar day (UTC+4), as loadVatCompany does.
  const rows = tx
    ? rowsOf(
        await tx.execute(
          sql`SELECT tax_registration_type, trn_vat_number,
                     ((tax_registration_date + interval '4 hours')::date)::text AS registration_date
                FROM companies WHERE id = ${companyId}`
        )
      )
    : (
        await pool.query(
          `SELECT tax_registration_type, trn_vat_number,
                  ((tax_registration_date + interval '4 hours')::date)::text AS registration_date
             FROM companies WHERE id = $1`,
          [companyId]
        )
      ).rows;
  const row = rows[0] as
    | {
        tax_registration_type: string | null;
        trn_vat_number: string | null;
        registration_date: string | null;
      }
    | undefined;
  return {
    registered: isVatRegistered(
      row
        ? { taxRegistrationType: row.tax_registration_type, trnVatNumber: row.trn_vat_number }
        : null
    ),
    registrationDate: row?.registration_date ?? null,
  };
}

/** Pure form of the per-document rule, for callers that load the registration once (T-2009). */
export function isVatRecoverableOn(
  reg: { registered: boolean; registrationDate: string | null },
  documentDate: string | Date | null | undefined
): boolean {
  if (!reg.registered) return false;
  if (!reg.registrationDate || !documentDate) return true;
  return isoDay(documentDate) >= reg.registrationDate;
}

/** ISO calendar day (YYYY-MM-DD) of a document date given as a string or Date. */
function isoDay(value: string | Date): string {
  return typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

/**
 * T-697: whether input VAT is recoverable on a document dated `documentDate`. Registered for the
 * company as a whole (companyIsVatRegistered) AND the document is not dated before
 * tax_registration_date: input VAT on a pre-registration document stays in the cost (nothing to
 * 1050, nothing in Box 9 / Box 10). No recorded registration date means no cut-off. Shared by bill
 * posting, receipts and stand-alone debit notes.
 */
export async function companyIsVatRegisteredOn(
  companyId: string,
  documentDate: string | Date | null | undefined,
  tx?: LedgerTx
): Promise<boolean> {
  const { registered, registrationDate } = await loadVatRegistration(companyId, tx);
  if (!registered) return false;
  if (!registrationDate || !documentDate) return true;
  return isoDay(documentDate) >= registrationDate;
}
