/**
 * T-385: keep firm client_communications rows in step with the email outbox. A row is logged
 * 'queued' with metadata.outboxId when the outbox holds the mail; this settles it from the
 * outbox outcome. Scoped to the outbox row's company; nothing else is touched.
 *
 *   outbox sent                    -> 'sent' (sent_at stamped now, from 'queued' only)
 *   outbox delivered               -> 'delivered' (from 'queued' | 'sent')
 *   outbox dead                    -> 'failed' (from 'queued' | 'sent')
 *   outbox bounced | complained    -> 'failed' (from 'queued' | 'sent' | 'delivered')
 * Any other outbox status (queued, sending, retrying ...) leaves the row as it is.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { clientCommunications, emailOutbox } from "../../shared/schema";
import { createLogger } from "../config/logger";

const log = createLogger("comms-reconcile");

const TARGET: Record<string, { to: string; from: string[] } | undefined> = {
  sent: { to: "sent", from: ["queued"] },
  delivered: { to: "delivered", from: ["queued", "sent"] },
  dead: { to: "failed", from: ["queued", "sent"] },
  // A provider can report a bounce or complaint after it first said delivered.
  bounced: { to: "failed", from: ["queued", "sent", "delivered"] },
  complained: { to: "failed", from: ["queued", "sent", "delivered"] },
};

function escapeLike(v: string): string {
  return v.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

/** Settle the communication log row linked to this outbox message. Never throws. */
export async function reconcileClientCommunication(
  outboxId: string,
  outboxStatus: string
): Promise<void> {
  const target = TARGET[outboxStatus];
  if (!target) return;
  try {
    const [row] = await db
      .select({ companyId: emailOutbox.companyId })
      .from(emailOutbox)
      .where(eq(emailOutbox.id, outboxId));
    if (!row?.companyId) return;
    await db
      .update(clientCommunications)
      .set({
        status: target.to,
        ...(target.to === "sent" ? { sentAt: new Date() } : {}),
      })
      .where(
        and(
          eq(clientCommunications.companyId, row.companyId),
          eq(clientCommunications.channel, "email"),
          inArray(clientCommunications.status, target.from),
          sql`${clientCommunications.metadata} LIKE ${`%"outboxId":"${escapeLike(outboxId)}"%`}`
        )
      );
  } catch {
    // The log row is a convenience view; a failed reconcile must never break delivery.
    // Log the outbox id only (no addresses or content).
    log.warn({ outboxId }, "Could not reconcile client communication from outbox");
  }
}
