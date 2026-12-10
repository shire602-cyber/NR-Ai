// T-1103: a credit or debit note's e-invoice waits until the invoice it refers to has reached the
// network. This file owns the whole rule so it is easy to change: the SQL below is used by the
// batch picker, the backlog alert, the claim (same transaction) and the status reads.
//
// The one rule that decides it is `originalReleasesNote` (TS) and its SQL twin
// `originalReleasesNoteSql`, side by side below: change both together.
// Released (sendable) when the original's e-invoice was delivered or accepted. Held when the
// original is still in flight, was never queued or failed for good, was rejected on validation
// (never reached the provider), ended badly at the provider (rejected, withdrawn, sending or
// delivery error, action required: NEEDS_REVIEW, a person must look at it) or was voided before it
// ever reached the network. An A-Cube "rejected" is the receiving access point's status and the
// buyer may never have seen the invoice, so it is not treated as a buyer decision. A provider that
// is still retrying (sending_failed, delivery_failed) is RETRYING: held, released on delivery. An original with
// no e-invoice document at all (issued before sending, or a cash sale) never holds: nothing stored
// says it should have been sent. A note that already tried the provider is never held.
import { sql, type SQL } from "drizzle-orm";
import type { AppDatabase } from "../../db";

export const PRECEDING_CODES = [
  "EINVOICE_PRECEDING_PENDING",
  "EINVOICE_PRECEDING_NOT_SENT",
  "EINVOICE_PRECEDING_REJECTED",
  "EINVOICE_PRECEDING_VOID",
  "EINVOICE_PRECEDING_NEEDS_REVIEW",
  "EINVOICE_PRECEDING_RETRYING",
] as const;
export type PrecedingHoldCode = (typeof PRECEDING_CODES)[number];

export interface PrecedingHold {
  code: PrecedingHoldCode;
  invoiceId: string;
  invoiceNumber: string;
  /** The note itself is queued, so it goes out by itself once released. */
  queued: boolean;
}

/** Provider statuses that end badly once the provider holds the document. */
export const NEEDS_REVIEW_PROVIDER_STATUSES = [
  "rejected",
  "withdrawn",
  "sending_error",
  "delivery_error",
  "action_required",
] as const;

export interface OriginalDocumentFacts {
  deliveryStatus: string | null;
  providerStatus: string | null;
  status: string;
}

/** TS twin of `originalReleasesNoteSql`: has the original reached the network successfully? */
export function originalReleasesNote(doc: OriginalDocumentFacts): boolean {
  return (
    doc.deliveryStatus === "delivered" ||
    (doc.providerStatus ?? "").trim().toLowerCase() === "accepted" ||
    (doc.providerStatus === null && (doc.status === "accepted" || doc.status === "cleared"))
  );
}

/** SQL twin of `originalReleasesNote`. Never NULL: every nullable column is coalesced. */
const originalReleasesNoteSql = sql`coalesce(
  od.delivery_status = 'delivered'
  OR lower(btrim(coalesce(od.provider_status, ''))) = 'accepted'
  OR (od.provider_status IS NULL AND od.status IN ('accepted', 'cleared')),
  false)`;

const REVIEW_STATUS_LIST = sql.join(
  NEEDS_REVIEW_PROVIDER_STATUSES.map((x) => sql`${x}`),
  sql`, `
);
/** The provider holds the document and is retrying it itself (sending_failed, delivery_failed). */
const RETRYING_SQL = sql`(NULLIF(od.provider_message_id, '') IS NOT NULL
  AND lower(btrim(coalesce(od.provider_status, ''))) IN ('sending_failed', 'delivery_failed'))`;
/** The provider holds the document and its status ended badly (a person must look at it). */
const NEEDS_REVIEW_SQL = sql`(NULLIF(od.provider_message_id, '') IS NOT NULL
  AND lower(btrim(coalesce(od.provider_status, ''))) IN (${REVIEW_STATUS_LIST}))`;

/** The note has not tried the provider yet (attempts 0, no claim, no provider id). */
function unattempted(d: string): SQL {
  const a = sql.raw(d);
  return sql`(${a}.attempts = 0 AND ${a}.submit_claimed_at IS NULL AND ${a}.provider_message_id IS NULL)`;
}

const REASON_SQL = sql`CASE
  WHEN o.status IN ('void', 'cancelled') THEN 'EINVOICE_PRECEDING_VOID'
  WHEN ${NEEDS_REVIEW_SQL} THEN 'EINVOICE_PRECEDING_NEEDS_REVIEW'
  WHEN ${RETRYING_SQL} THEN 'EINVOICE_PRECEDING_RETRYING'
  WHEN od.status = 'rejected' OR od.delivery_status = 'rejected' THEN 'EINVOICE_PRECEDING_REJECTED'
  WHEN NULLIF(od.provider_message_id, '') IS NULL AND od.next_retry_at IS NULL
       AND od.submit_claimed_at IS NULL THEN 'EINVOICE_PRECEDING_NOT_SENT'
  ELSE 'EINVOICE_PRECEDING_PENDING' END`;

/** SQL predicate: the einvoice_documents row aliased `d` is a held note. Pure primary-key lookups. */
export function heldNoteSql(d: string, opts: { includeNeedsReview?: boolean } = {}): SQL {
  const a = sql.raw(d);
  // The backlog alert counts NEEDS_REVIEW and RETRYING notes (it only counts after 15 minutes) (nobody else is told), so it asks to leave them out.
  const skipReview =
    opts.includeNeedsReview === false
      ? sql`AND NOT ${NEEDS_REVIEW_SQL} AND NOT ${RETRYING_SQL}`
      : sql``;
  return sql`EXISTS (
    SELECT 1 FROM invoices n
      JOIN invoices o ON o.id = n.original_invoice_id AND o.company_id = n.company_id
      JOIN einvoice_documents od ON od.invoice_id = o.id AND od.company_id = o.company_id
     WHERE n.id = ${a}.invoice_id AND n.company_id = ${a}.company_id
       AND n.invoice_type IN ('credit_note', 'debit_note')
       AND ${unattempted(d)}
       AND NOT ${originalReleasesNoteSql}
       ${skipReview})`;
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
    SELECT d.invoice_id AS note_id, o.id AS original_id, o.number AS original_number, (d.next_retry_at IS NOT NULL) AS queued,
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
       AND NOT ${originalReleasesNoteSql}`);
  for (const r of res.rows as Array<{
    note_id: string;
    original_id: string;
    original_number: string;
    queued: boolean;
    code: PrecedingHoldCode;
  }>)
    out.set(r.note_id, {
      code: r.code,
      invoiceId: r.original_id,
      invoiceNumber: r.original_number,
      queued: r.queued,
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
