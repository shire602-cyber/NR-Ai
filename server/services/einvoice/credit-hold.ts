// T-1103: a credit or debit note's e-invoice waits until the invoice it refers to has reached the
// network. This file owns the whole rule so it is easy to change: the SQL below is used by the
// batch picker, the backlog alert, the claim (same transaction) and the status reads.
//
// Released (sendable) when the original's e-invoice was delivered, accepted, or declined by the
// BUYER after delivery (a credit note is how that is corrected). Held when the original is still
// in flight, was never queued or failed for good, was rejected on validation (never reached the
// buyer) or was voided before it ever reached the network. An original with no e-invoice document
// at all (issued before sending, or a cash sale) never holds: nothing stored says it should have
// been sent. A note that already tried the provider is never held (its recovery must go on).
import { sql, type SQL } from "drizzle-orm";
import type { AppDatabase } from "../../db";

export const PRECEDING_CODES = [
  "EINVOICE_PRECEDING_PENDING",
  "EINVOICE_PRECEDING_NOT_SENT",
  "EINVOICE_PRECEDING_REJECTED",
  "EINVOICE_PRECEDING_VOID",
] as const;
export type PrecedingHoldCode = (typeof PRECEDING_CODES)[number];

export interface PrecedingHold {
  code: PrecedingHoldCode;
  invoiceId: string;
  invoiceNumber: string;
}

/** The original's document reached the network successfully (delivered, accepted or buyer-declined). */
const ORIGINAL_REACHED_NETWORK = sql`(
  od.delivery_status = 'delivered'
  OR lower(btrim(coalesce(od.provider_status, ''))) = 'accepted'
  OR (NULLIF(od.provider_message_id, '') IS NOT NULL
      AND lower(btrim(coalesce(od.provider_status, ''))) = 'rejected')
  OR (od.provider_status IS NULL AND od.status IN ('accepted', 'cleared'))
)`;

/** The note has not tried the provider yet (attempts 0, no claim, no provider id). */
function unattempted(d: string): SQL {
  const a = sql.raw(d);
  return sql`(${a}.attempts = 0 AND ${a}.submit_claimed_at IS NULL AND ${a}.provider_message_id IS NULL)`;
}

const REASON_SQL = sql`CASE
  WHEN o.status IN ('void', 'cancelled') THEN 'EINVOICE_PRECEDING_VOID'
  WHEN od.status = 'rejected' OR od.delivery_status = 'rejected' THEN 'EINVOICE_PRECEDING_REJECTED'
  WHEN NULLIF(od.provider_message_id, '') IS NULL AND od.next_retry_at IS NULL
       AND od.submit_claimed_at IS NULL THEN 'EINVOICE_PRECEDING_NOT_SENT'
  ELSE 'EINVOICE_PRECEDING_PENDING' END`;

/** SQL predicate: the einvoice_documents row aliased `d` is a held note. Pure primary-key lookups. */
export function heldNoteSql(d: string): SQL {
  const a = sql.raw(d);
  return sql`EXISTS (
    SELECT 1 FROM invoices n
      JOIN invoices o ON o.id = n.original_invoice_id AND o.company_id = n.company_id
      JOIN einvoice_documents od ON od.invoice_id = o.id AND od.company_id = o.company_id
     WHERE n.id = ${a}.invoice_id AND n.company_id = ${a}.company_id
       AND n.invoice_type IN ('credit_note', 'debit_note')
       AND ${unattempted(d)}
       AND NOT ${ORIGINAL_REACHED_NETWORK})`;
}

/** The hold (with its reason) of each given note, one query for any number of notes. */
export async function loadPrecedingHolds(
  conn: Pick<AppDatabase, "execute">,
  companyId: string,
  invoiceIds: readonly string[]
): Promise<Map<string, PrecedingHold>> {
  const out = new Map<string, PrecedingHold>();
  if (invoiceIds.length === 0) return out;
  const res = await conn.execute(sql`
    SELECT d.invoice_id AS note_id, o.id AS original_id, o.number AS original_number,
           ${REASON_SQL} AS code
      FROM einvoice_documents d
      JOIN invoices n ON n.id = d.invoice_id AND n.company_id = d.company_id
      JOIN invoices o ON o.id = n.original_invoice_id AND o.company_id = n.company_id
      JOIN einvoice_documents od ON od.invoice_id = o.id AND od.company_id = o.company_id
     WHERE d.company_id = ${companyId}
       AND d.invoice_id IN (${sql.join(
         invoiceIds.map((id) => sql`${id}`),
         sql`, `
       )})
       AND n.invoice_type IN ('credit_note', 'debit_note')
       AND ${unattempted("d")}
       AND NOT ${ORIGINAL_REACHED_NETWORK}`);
  for (const r of res.rows as Array<{
    note_id: string;
    original_id: string;
    original_number: string;
    code: PrecedingHoldCode;
  }>)
    out.set(r.note_id, {
      code: r.code,
      invoiceId: r.original_id,
      invoiceNumber: r.original_number,
    });
  return out;
}

export async function loadPrecedingHold(
  conn: Pick<AppDatabase, "execute">,
  companyId: string,
  invoiceId: string
): Promise<PrecedingHold | null> {
  return (await loadPrecedingHolds(conn, companyId, [invoiceId])).get(invoiceId) ?? null;
}
