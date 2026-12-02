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

const log = createLogger("email-intake");

export interface PollSummary {
  ran: boolean;
  reason?: string;
  messagesFetched: number;
  messagesIngested: number;
  messagesIgnored: number;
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

    try {
      const normalized = normalizeInboundMessage(msg, matched);
      const stored = await storage.createEmailIntakeMessage({
        companyId: normalized.companyId,
        sourceId: normalized.sourceId,
        providerMessageId: normalized.providerMessageId,
        fromEmail: normalized.fromEmail,
        subject: normalized.subject,
        receivedAt: normalized.receivedAt,
        attachmentCount: normalized.attachments.length,
        status: "received",
      });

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
        if (isDuplicateAttachment(att.sha256, dedup.blocking)) {
          // (company_id, sha256) is unique, so a duplicate gets no second row.
          summary.duplicatesSkipped++;
          continue;
        }
        let docId = dedup.failed.get(att.sha256);
        if (docId) {
          // A failed row already owns this (company, hash): reuse it rather than insert (the
          // unique key forbids a second row and a migration is out of scope).
          await storage.resetEmailIntakeDocumentForRetry(docId, normalized.companyId, {
            messageId: stored.id,
            filename: att.filename,
            mimeType: att.mimeType,
            byteSize: att.byteSize,
            docKind: att.docKind,
          });
          dedup.failed.delete(att.sha256);
        } else {
          const doc = await storage.createEmailIntakeDocument({
            messageId: stored.id,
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
        summary.documentsStored++;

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
      await storage.updateEmailIntakeMessageStatus(stored.id, messageStatusFor(outcomes));
      summary.messagesIngested++;
    } catch (err) {
      // Idempotency: a unique-constraint hit on provider_message_id means we
      // already ingested this email — treat as ignored, not an error.
      summary.messagesIgnored++;
      log.warn({ err, providerMessageId: msg.providerMessageId }, "intake message skipped");
    }
  }

  log.info(summary, "email intake ingest complete");
  return summary;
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
