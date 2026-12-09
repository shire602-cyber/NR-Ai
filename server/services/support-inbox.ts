/**
 * Support inbox: the one place server code learns where a support request goes.
 *
 * `SUPPORT_INBOX_EMAIL` (optional, validated in server/config/env.ts) overrides the brand constant.
 * Read live from the environment so tests and ops changes take effect without a restart of the
 * module graph. An invalid value falls back to the brand address (env validation already refuses
 * to boot with a malformed one).
 *
 * `notifySupport` enqueues through the durable outbox (sendEmail). It never throws: a notification
 * failure must not fail the visitor's request, but it is always logged. With no provider the row is
 * held as `blocked_no_provider` and is released when a provider appears; nothing counts as sent.
 */
import { z } from "zod";
import { supportEmail as brandSupportEmail } from "../../shared/marketing-brand";
import { createLogger } from "../config/logger";
import { sendEmail, type SendEmailResult } from "./email.service";

const logger = createLogger("support-inbox");
const emailSchema = z.string().trim().email().max(254);

export function getSupportInboxEmail(): string {
  const raw = process.env.SUPPORT_INBOX_EMAIL?.trim();
  if (!raw) return brandSupportEmail;
  const parsed = emailSchema.safeParse(raw);
  return parsed.success ? parsed.data : brandSupportEmail;
}

export interface SupportNotification {
  subject: string;
  lines: string[];
  category: string;
  idempotencyKey: string;
  replyTo?: string | null;
  companyId?: string | null;
  relatedEntityType?: string | null;
  relatedEntityId?: string | null;
}

/** Enqueue a support notification. Returns the outbox result, or null if enqueueing threw. */
export async function notifySupport(n: SupportNotification): Promise<SendEmailResult | null> {
  try {
    const result = await sendEmail(getSupportInboxEmail(), n.subject, n.lines.join("\n"), {
      replyTo: n.replyTo ?? null,
      category: n.category,
      sensitive: true,
      idempotencyKey: n.idempotencyKey,
      companyId: n.companyId ?? null,
      relatedEntityType: n.relatedEntityType ?? null,
      relatedEntityId: n.relatedEntityId ?? null,
    });
    if (!result.queued && !result.sent) {
      logger.error(
        { category: n.category, status: result.status },
        "Support notification could not be stored"
      );
    }
    return result;
  } catch (err) {
    logger.error(
      { category: n.category, err: (err as Error)?.message },
      "Support notification failed"
    );
    return null;
  }
}
