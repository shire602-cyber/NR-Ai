// Orchestrates one intake poll: fetch raw messages from the configured mailbox
// source, route each by sender → company, gate (allowlist + DKIM), de-dup
// attachments by content hash, and persist the message + document rows.
//
// OCR hand-off (creating `receipts` from each processable attachment) lands in
// P2; P1 stops at durable, de-duplicated ingestion. With the unconfigured source
// (the default) this is a safe no-op: fetchNewMessages returns [].
//
// See docs/EMAIL_INTAKE_PILOT.md.

import { storage } from "../storage";
import { createLogger } from "../config/logger";
import { getEmailIntakeSource, isEmailIntakeEnabled } from "./email-intake-provider";
import {
  AMBIGUOUS_SENDER,
  evaluateSenderGate,
  extractSenderAddress,
  isDuplicateAttachment,
  matchSenderToCompany,
  normalizeInboundMessage,
  type EmailSourceRef,
  type NormalizedIntakeAttachment,
  type RawInboundMessage,
} from "./email-intake";
import { listFirmActiveSourceRefs } from "./email-intake-mapping.service";
import { extractReceiptToOcr } from "./ocr-extraction.service";
import { runAutopilot, type OcrReceipt, type AutopilotResult } from "./receipt-autopilot.service";
import { AiQuotaExceededError } from "./ai/usage-meter";
import type { EmailIntakeDocument, EmailIntakeMessage } from "../../shared/schema";

const log = createLogger("email-intake");

export interface PollSummary {
  ran: boolean;
  reason?: string;
  messagesFetched: number;
  messagesIngested: number;
  messagesIgnored: number;
  /** T-293: messages that hit a real error (marked `error`, retried on re-delivery). */
  messagesFailed: number;
  documentsStored: number;
  duplicatesSkipped: number;
  /** Receipts created by the autopilot from ingested documents (P2). */
  receiptsCreated: number;
  autoPosted: number;
  queuedForReview: number;
}

const EMPTY: PollSummary = {
  ran: false,
  messagesFetched: 0,
  messagesIngested: 0,
  messagesIgnored: 0,
  messagesFailed: 0,
  documentsStored: 0,
  duplicatesSkipped: 0,
  receiptsCreated: 0,
  autoPosted: 0,
  queuedForReview: 0,
};

/** Injectable seams so the orchestration is testable without a model or DB. */
export interface PollDeps {
  extract: (args: {
    content: Buffer;
    mimeType: string;
    companyId?: string;
  }) => Promise<OcrReceipt | null>;
  autopilot: (companyId: string, uploadedBy: string, ocr: OcrReceipt) => Promise<AutopilotResult>;
}

const defaultDeps: PollDeps = {
  extract: (a) => extractReceiptToOcr(a),
  autopilot: runAutopilot,
};

/**
 * Run a single poll for one firm. `accessibleCompanyIds` scopes which client
 * companies' sender mappings are eligible (firm_owner = all clients).
 */
export async function pollEmailIntakeOnce(args: {
  accessibleCompanyIds: string[];
  since: Date;
  /** The firm user receipts are attributed to (created_by on auto-posts). */
  uploadedBy?: string;
  /**
   * T-119: the firm the poll runs for. Ambiguity ("one sender, two clients") is decided against
   * the firm-wide active mappings, and only messages routed to an accessible client are ingested.
   */
  firmScope: { firmId: string; isNr: boolean };
  deps?: PollDeps;
}): Promise<PollSummary> {
  const deps = args.deps ?? defaultDeps;
  if (!isEmailIntakeEnabled()) return { ...EMPTY, reason: "feature_disabled" };

  const source = getEmailIntakeSource();
  if (!source.configured) return { ...EMPTY, reason: "mailbox_not_configured" };

  const refs = await listFirmActiveSourceRefs(args.firmScope);

  const raw = await source.fetchNewMessages(args.since);
  return ingestRawMessages({
    raw,
    refs,
    deps,
    uploadedBy: args.uploadedBy,
    allowedCompanyIds: new Set(args.accessibleCompanyIds),
    firmId: args.firmScope.firmId,
  });
}

/**
 * Shared ingest: route each raw message by sender, gate (allowlist + DKIM),
 * dedup attachments, persist, and OCR→autopilot each one. Used by BOTH the
 * poll-based source and the inbound webhook. `refs` is the set of active
 * sender→company mappings to match against.
 */
export async function ingestRawMessages(args: {
  raw: RawInboundMessage[];
  refs: EmailSourceRef[];
  deps?: PollDeps;
  uploadedBy?: string;
  /** When set, a message routed to any other company is left alone (restricted poller). */
  allowedCompanyIds?: Set<string>;
  /** Firm the batch is routed for; only used to make unrouted-mail log lines attributable. */
  firmId?: string;
}): Promise<PollSummary> {
  const deps = args.deps ?? defaultDeps;
  const refs = args.refs;
  const summary: PollSummary = { ...EMPTY, ran: true, messagesFetched: args.raw.length };
  // Per-company dedup state, lazily loaded. `blocking` holds hashes of documents that are
  // processed, skipped or still pending; `failed` maps a hash whose OCR failed to its row id,
  // so a re-sent copy is processed again instead of rejected as a duplicate (T-246).
  // Pending rows older than 24h (T-260) also land in `failed`: storage treats them as retryable.
  const hashCache = new Map<string, { blocking: Set<string>; failed: Map<string, string> }>();

  for (const msg of args.raw) {
    const found = matchSenderToCompany(msg.fromHeader, refs);
    if (found === AMBIGUOUS_SENDER) {
      // T-119: the sender is linked to more than one client; routing to either could put the
      // mail in the wrong company's books. Leave it unrouted until a human removes one mapping.
      summary.messagesIgnored++;
      // Error level on purpose: the mail is dropped and the webhook still answers 200, so this
      // line is the only trace until the durable unrouted queue exists. Sender address only.
      log.error(
        {
          firmId: args.firmId,
          from: extractSenderAddress(msg.fromHeader),
          reason: "ambiguous_sender",
          providerMessageId: msg.providerMessageId,
        },
        "intake message not routed: sender is mapped to more than one client"
      );
      continue;
    }
    const matched = found;
    if (matched && args.allowedCompanyIds && !args.allowedCompanyIds.has(matched.companyId)) {
      summary.messagesIgnored++;
      continue;
    }
    const gate = evaluateSenderGate({ source: matched, dkimPass: msg.dkimPass });
    if (!gate.ingest || !matched) {
      summary.messagesIgnored++;
      // unknown_sender is warn: the poll re-fetches a 24h window, so spam would flood error logs.
      const logGate = gate.reason === "unknown_sender" ? log.warn.bind(log) : log.error.bind(log);
      logGate(
        {
          firmId: args.firmId,
          from: extractSenderAddress(msg.fromHeader),
          reason: gate.reason,
          providerMessageId: msg.providerMessageId,
        },
        "intake message not routed: sender failed the intake gate"
      );
      continue;
    }

    let stored: EmailIntakeMessage | undefined;
    try {
      const normalized = normalizeInboundMessage(msg, matched);
      // T-293: documents this message already owns (non-empty only when resuming a partial run).
      const ownDocs = new Map<string, EmailIntakeDocument>();
      try {
        stored = await storage.createEmailIntakeMessage({
          companyId: normalized.companyId,
          sourceId: normalized.sourceId,
          providerMessageId: normalized.providerMessageId,
          fromEmail: normalized.fromEmail,
          subject: normalized.subject,
          receivedAt: normalized.receivedAt,
          attachmentCount: normalized.attachments.length,
          status: "received",
        });
      } catch (insertErr) {
        // Only a unique violation means "this provider message id exists already". Anything
        // else is a real failure and falls through to the outer handler.
        if (!isUniqueViolation(insertErr)) throw insertErr;
        const existing = await storage.getEmailIntakeMessageByProviderId(
          normalized.companyId,
          normalized.providerMessageId
        );
        if (!existing || !RESUMABLE_STATUSES.has(existing.status)) {
          // Finished (done/ignored), or owned by another company: nothing to resume.
          summary.messagesIgnored++;
          log.info(
            { providerMessageId: msg.providerMessageId, status: existing?.status },
            "intake message already ingested; skipped"
          );
          continue;
        }
        stored = existing;
        for (const d of await storage.listEmailIntakeDocumentsForMessage(
          existing.id,
          normalized.companyId
        )) {
          ownDocs.set(d.sha256, d);
        }
        log.warn(
          { providerMessageId: msg.providerMessageId, status: existing.status },
          "resuming intake message after a partial failure"
        );
      }
      const messageRow = stored;

      let dedup = hashCache.get(normalized.companyId);
      if (!dedup) {
        dedup = {
          blocking: new Set(await storage.getEmailIntakeHashesForCompany(normalized.companyId)),
          failed: new Map(await storage.getFailedEmailIntakeDocumentIds(normalized.companyId)),
        };
        hashCache.set(normalized.companyId, dedup);
      }

      const outcomes: AttachmentOutcome[] = [];
      for (const att of normalized.attachments) {
        const own = ownDocs.get(att.sha256);
        if (own && (own.ocrStatus === "processed" || own.ocrStatus === "skipped")) {
          // T-293: stored and finished by the earlier attempt of this same message.
          outcomes.push("done");
          continue;
        }
        if (!own && isDuplicateAttachment(att.sha256, dedup.blocking)) {
          // (company_id, sha256) is unique, so a duplicate gets no second row.
          summary.duplicatesSkipped++;
          continue;
        }
        const failedDocId = dedup.failed.get(att.sha256);
        let docId: string;
        if (own) {
          // T-293: stored by the earlier attempt but OCR never finished (pending/error): run it
          // again on the same row. No second row, and documentsStored does not count it twice.
          docId = own.id;
          dedup.failed.delete(att.sha256);
        } else if (failedDocId) {
          // A failed row already owns this (company, hash): reuse it rather than insert (the
          // unique key forbids a second row and a migration is out of scope).
          docId = failedDocId;
          await storage.resetEmailIntakeDocumentForRetry(docId, normalized.companyId, {
            messageId: messageRow.id,
            filename: att.filename,
            mimeType: att.mimeType,
            byteSize: att.byteSize,
            docKind: att.docKind,
          });
          dedup.failed.delete(att.sha256);
        } else {
          const doc = await storage.createEmailIntakeDocument({
            messageId: messageRow.id,
            companyId: normalized.companyId,
            filename: att.filename,
            mimeType: att.mimeType,
            byteSize: att.byteSize,
            sha256: att.sha256,
            docKind: att.docKind,
            ocrStatus: "pending",
            isDuplicate: false,
          });
          docId = doc.id;
        }
        dedup.blocking.add(att.sha256);
        if (!own) summary.documentsStored++;

        // P2: OCR + autopilot for processable, non-duplicate attachments. Bytes
        // are still in memory here, so nothing extra is persisted to disk.
        const outcome = await processAttachment({
          att,
          docId,
          companyId: normalized.companyId,
          uploadedBy: args.uploadedBy ?? matched.id,
          deps,
          summary,
        });
        outcomes.push(outcome);
        if (outcome === "error") {
          // A failed hash must not block a later copy, even in the same batch.
          dedup.blocking.delete(att.sha256);
          dedup.failed.set(att.sha256, docId);
        }
      }
      await storage.updateEmailIntakeMessageStatus(
        messageRow.id,
        messageStatusFor(outcomes),
        null,
        messageRow.companyId
      );
      summary.messagesIngested++;
    } catch (err) {
      // T-293: a real failure (the unique-violation case is handled above). Mark the message
      // `error` so the provider's retry resumes it, count it, and let the webhook answer 500.
      summary.messagesFailed++;
      log.error(
        { err, providerMessageId: msg.providerMessageId, companyId: matched.companyId },
        "intake message failed; marked error for retry"
      );
      if (stored) {
        try {
          await storage.updateEmailIntakeMessageStatus(
            stored.id,
            "error",
            errorText(err),
            stored.companyId
          );
        } catch (markErr) {
          log.error({ err: markErr, messageId: stored.id }, "could not mark intake message error");
        }
      }
    }
  }

  log.info(summary, "email intake ingest complete");
  return summary;
}

/** A message in one of these states had an interrupted run; a re-delivery resumes it. */
const RESUMABLE_STATUSES = new Set(["received", "processing", "error", "partially_processed"]);

/** pg 23505, directly or wrapped (drizzle puts the driver error on `cause`). */
function isUniqueViolation(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 3 && cur && typeof cur === "object"; i++) {
    if ((cur as { code?: unknown }).code === "23505") return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

type AttachmentOutcome = "done" | "pending" | "error";

/**
 * done: every attachment finished. partially_processed: some finished, some failed or are waiting
 * (pending, e.g. AI quota). error: none finished and one failed. processing: only waiting ones.
 */
function messageStatusFor(outcomes: AttachmentOutcome[]): string {
  const unfinished = outcomes.filter((o) => o !== "done");
  if (unfinished.length === 0) return "done";
  if (unfinished.length < outcomes.length) return "partially_processed";
  return unfinished.includes("error") ? "error" : "processing";
}

/**
 * OCR one attachment and run the receipt autopilot, linking the created receipt
 * back to the intake document. Resilient: a failure here marks the doc 'error'
 * and leaves the rest of the batch unaffected. Non-processable attachments
 * (unsupported type) are marked 'skipped'.
 */
async function processAttachment(args: {
  att: NormalizedIntakeAttachment;
  docId: string;
  companyId: string;
  uploadedBy: string;
  deps: PollDeps;
  summary: PollSummary;
}): Promise<AttachmentOutcome> {
  const { att, docId, companyId, uploadedBy, deps, summary } = args;
  if (!att.processable) {
    await storage.updateEmailIntakeDocument(docId, { ocrStatus: "skipped" });
    return "done";
  }
  try {
    const ocr = await deps.extract({
      content: att.content,
      mimeType: att.mimeType,
      companyId,
    });
    if (!ocr) {
      // No provider configured, or extraction declined — leave for retry/manual.
      await storage.updateEmailIntakeDocument(docId, { ocrStatus: "pending" });
      return "pending";
    }
    const result = await deps.autopilot(companyId, uploadedBy, ocr);
    await storage.updateEmailIntakeDocument(docId, {
      ocrStatus: "processed",
      receiptId: result.receiptId,
    });
    summary.receiptsCreated++;
    if (result.autoPosted) summary.autoPosted++;
    if (result.queuedForReview) summary.queuedForReview++;
    return "done";
  } catch (err) {
    if (err instanceof AiQuotaExceededError) {
      // Over the monthly AI cap is not a document fault: leave it pending, never failed.
      log.warn({ docId }, "attachment OCR deferred: AI quota exhausted");
      await storage.updateEmailIntakeDocument(docId, { ocrStatus: "pending" });
      return "pending";
    }
    log.warn({ err, docId }, "attachment OCR/autopilot failed");
    await storage.updateEmailIntakeDocument(docId, { ocrStatus: "error" });
    return "error";
  }
}
