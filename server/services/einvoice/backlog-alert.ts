// Operator alert for e-invoices that have waited too long. It runs as its own job (separate from
// "einvoice.retry"), so it still fires when the send job is stuck, hung or not running at all.
//
// What counts as waiting: a document the customer asked to send (the delivery "queued" event; the
// document row's creation time when no such event exists) that has not reached the provider yet:
// queued, backing off after a transport failure, or stuck claimed. Documents waiting on a person
// (rejected, needs link, stopped or not set up: no retry time and no claim) never count.
// A credit or debit note held for its invoice (credit-hold.ts) does not count either: the invoice it
// waits for is the one that is counted. Exception: a note held because its invoice needs review
// (NEEDS_REVIEW) or is still being retried by the provider (RETRYING) does count, since nothing else would tell anyone.
import { sql } from "drizzle-orm";
import { db } from "../../db";
import { createLogger } from "../../config/logger";
import { captureExceptionAndAlert } from "../monitoring";
import { opsAlertPathActive } from "../ops-alerts";
import { heldNoteSql } from "./credit-hold";

const log = createLogger("einvoice-backlog-alert");

export const BACKLOG_AGE_MS = 15 * 60_000;
export const BACKLOG_ALERT_INTERVAL_MS = 60 * 60_000;

export interface BacklogSummary {
  waiting: number;
  oldestMinutes: number;
}

export async function einvoiceBacklog(now: Date = new Date()): Promise<BacklogSummary> {
  const cutoff = new Date(now.getTime() - BACKLOG_AGE_MS);
  const res = await db.execute(sql`
    SELECT count(*)::int AS n,
           COALESCE(floor(extract(epoch FROM (${now}::timestamp - min(asked_at))) / 60), 0)::int AS oldest
      FROM (
        SELECT COALESCE(
                 (SELECT max(e.created_at) FROM einvoice_document_events e
                   WHERE e.invoice_id = d.invoice_id AND e.track = 'delivery' AND e.to_status = 'queued'),
                 d.created_at) AS asked_at
          FROM einvoice_documents d
         WHERE d.status IN ('generated', 'failed')
           AND d.provider_message_id IS NULL
           AND (d.next_retry_at IS NOT NULL OR d.submit_claimed_at IS NOT NULL)
           AND NOT ${heldNoteSql("d", { includeNeedsReview: false })}
      ) waiting
     WHERE asked_at <= ${cutoff}`);
  const row = (res.rows as Array<{ n: number; oldest: number }>)[0];
  return { waiting: Number(row?.n ?? 0), oldestMinutes: Number(row?.oldest ?? 0) };
}

let lastAlertAt = 0;
export function resetBacklogAlertState(): void {
  lastAlertAt = 0;
}

/** Check the backlog and email the operators at most once an hour while it lasts. */
export async function runEInvoiceBacklogAlert(
  now: Date = new Date()
): Promise<{ waiting: number; oldestMinutes: number; alerted: boolean }> {
  const summary = await einvoiceBacklog(now);
  if (summary.waiting === 0) return { ...summary, alerted: false };
  log.warn(summary, "E-invoices have waited over 15 minutes");
  if (now.getTime() - lastAlertAt < BACKLOG_ALERT_INTERVAL_MS)
    return { ...summary, alerted: false };
  if (!opsAlertPathActive()) {
    // No OPS_ALERT_EMAIL (or no mail provider): the log line above is all there is, and the next
    // run tries again once an address is set. The admin health page also shows the counts.
    return { ...summary, alerted: false };
  }
  const outcome = await captureExceptionAndAlert(new Error("E-invoice backlog"), {
    jobName: "einvoice.backlogAlert",
    code: "EINVOICE_BACKLOG",
    note: `${summary.waiting} e-invoices waiting over 15 minutes, oldest ${summary.oldestMinutes} minutes`,
  });
  const alerted = outcome.status === "queued";
  if (alerted) lastAlertAt = now.getTime();
  return { ...summary, alerted };
}
