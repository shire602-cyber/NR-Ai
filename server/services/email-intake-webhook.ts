// Inbound-webhook adapter for email document intake.
//
// An email provider (Mailgun / Postmark / SendGrid Inbound Parse, etc.) is
// pointed at POST /api/webhooks/email-intake. It calls us with the parsed email
// + attachments. We verify the provider's HMAC signature, map the payload to the
// internal RawInboundMessage shape, and hand it to the shared ingest pipeline
// (ingestRawMessages) — the same one the poll-based source uses.
//
// The two functions here are pure (no I/O) so signature checking and payload
// mapping are unit-tested without a live provider. See docs/EMAIL_INTAKE_PILOT.md.

import crypto from "node:crypto";
import { hashAttachment, type RawInboundMessage, type RawAttachment } from "./email-intake";

/**
 * Verify a provider HMAC-SHA256 signature over the exact raw request body.
 * Timing-safe. `signature` is the hex digest the provider sent in its header.
 */
export function verifyInboundSignature(
  rawBody: Buffer | string,
  signature: string | undefined | null,
  secret: string | undefined | null
): boolean {
  if (!signature || !secret) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
  const expected = crypto.createHmac("sha256", secret).update(body).digest("hex");
  // Strip a "sha256=" prefix some providers add.
  const provided = signature.startsWith("sha256=") ? signature.slice(7) : signature;
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(provided.length % 2 === 0 ? provided : "", "hex");
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function firstString(...vals: unknown[]): string {
  for (const v of vals) if (typeof v === "string" && v.length > 0) return v;
  return "";
}

function toDate(v: unknown): Date {
  if (typeof v === "number") return new Date(v > 1e12 ? v : v * 1000); // s or ms epoch
  if (typeof v === "string") {
    const d = new Date(v);
    if (!isNaN(d.getTime())) return d;
  }
  return new Date();
}

interface RawPayloadAttachment {
  filename?: string;
  name?: string;
  contentType?: string;
  type?: string;
  content?: string; // base64
  contentBase64?: string;
  data?: string;
}

/** sha256 over from, subject, raw timestamp (or body text) and the attachment hashes (NUL-separated). */
function deriveFallbackMessageId(
  from: string,
  subject: string,
  timestamp: string,
  attachmentHashes: string[]
): string {
  const digest = crypto
    .createHash("sha256")
    .update([from, subject, timestamp, ...attachmentHashes].join("\0"))
    .digest("hex");
  return `derived:${digest}`;
}

/**
 * Map a provider's inbound-email JSON to RawInboundMessage[]. Defensive about
 * field naming so it tolerates Mailgun/Postmark/SendGrid-style shapes; the
 * provider should be configured to deliver base64 attachment content.
 * Returns [] for anything unparseable.
 */
export function parseInboundEmail(input: unknown): RawInboundMessage[] {
  if (!input || typeof input !== "object") return [];
  const payload = input as Record<string, unknown>;

  const fromHeader = firstString(payload.from, payload.sender, payload.From, payload["from_email"]);
  if (!fromHeader) return [];

  const suppliedId = firstString(
    payload.messageId,
    payload.MessageID,
    payload["message-id"],
    payload["Message-Id"],
    payload.id
  );

  const subject = firstString(payload.subject, payload.Subject);
  const rawTimestamp = payload.timestamp ?? payload.receivedAt ?? payload.Date ?? payload.date;
  const receivedAt = toDate(rawTimestamp);

  // DKIM pass can arrive as a boolean, a verdict object, or an SPF/DKIM string.
  let dkimPass: boolean | undefined;
  if (typeof payload.dkimPass === "boolean") dkimPass = payload.dkimPass;
  else if (payload.dkim && typeof payload.dkim === "object")
    dkimPass = (payload.dkim as { pass?: unknown }).pass === true;
  else if (typeof payload.dkim === "string") dkimPass = /pass/i.test(payload.dkim);

  const rawAtts: RawPayloadAttachment[] = Array.isArray(payload.attachments)
    ? (payload.attachments as RawPayloadAttachment[])
    : [];
  const attachments: RawAttachment[] = rawAtts
    .map((a): RawAttachment | null => {
      const content = firstString(a.content, a.contentBase64, a.data);
      const filename = firstString(a.filename, a.name);
      if (!content) return null;
      return {
        filename: filename || "attachment",
        mimeType: firstString(a.contentType, a.type) || "application/octet-stream",
        content, // base64; hashAttachment/normalizeInboundMessage decode it
      };
    })
    .filter((a): a is RawAttachment => a !== null);

  // T-293: an id-less payload gets a deterministic id, so a provider retry of the same email maps
  // to the same message row instead of creating a duplicate (the old fallback was a random UUID).
  const timestampText =
    typeof rawTimestamp === "string" || typeof rawTimestamp === "number"
      ? String(rawTimestamp)
      : "";
  // Without a timestamp two distinct emails with the same sender, subject and attachments would
  // collide, so the body text joins the hash; with neither, only a random id is safe.
  const bodyText = timestampText
    ? ""
    : firstString(
        payload.text,
        payload.html,
        payload.body,
        payload["body-plain"],
        payload["stripped-text"],
        payload.TextBody,
        payload.HtmlBody
      );
  const providerMessageId =
    suppliedId ||
    (timestampText || bodyText
      ? deriveFallbackMessageId(
          fromHeader,
          subject,
          timestampText || `body:${bodyText}`,
          attachments.map((a) => hashAttachment(a.content))
        )
      : crypto.randomUUID());

  return [{ providerMessageId, fromHeader, subject, receivedAt, dkimPass, attachments }];
}
