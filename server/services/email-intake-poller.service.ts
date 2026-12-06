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
import { DomainError } from "../errors";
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
  /** T-293: permanent input errors (e.g. oversize): logged, not retried, webhook still 2xx. */
  messagesRejected: number;
  /** T-293: a document of the message is claimed by a live run; retry after the lease. */
  messagesDeferred: number;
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
  messagesRejected: 0,
  messagesDeferred: 0,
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
        if (!existing) {
          // 23505 but no row for this company: the provider message id collides with another
          // company's message (the unique key is global). The mail is dropped, so say so loudly.
          log.error(
            { providerMessageId: msg.providerMessageId, companyId: normalized.companyId },
            "intake message id already used by another company; message not ingested"
          );
          summary.messagesIgnored++;
          continue;
        }
        if (!RESUMABLE_STATUSES.has(existing.status)) {
          // Finished (done/ignored), or owned by another company: nothing to resume.
          summary.messagesIgnored++;
          log.info(
            { providerMessageId: msg.providerMessageId, status: existing.status },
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
      let contended = false;
      let contendedCount = 0;
      for (const att of normalized.attachments) {
        // T-307: rows stored before the hash was normalised hold the raw-bytes hash; a hit on
        // either hash is the same file.
        const hashes = att.legacySha256 ? [att.sha256, att.legacySha256] : [att.sha256];
        const own = hashes.map((h) => ownDocs.get(h)).find(Boolean);
        if (own && (own.ocrStatus === "processed" || own.ocrStatus === "skipped")) {
          // T-293: stored and finished by the earlier attempt of this same message.
          outcomes.push("done");
          continue;
        }
        if (!own && hashes.some((h) => isDuplicateAttachment(h, dedup.blocking))) {
          // (company_id, sha256) is unique, so a duplicate gets no second row.
          summary.duplicatesSkipped++;
          continue;
        }
        const failedKey = hashes.find((h) => dedup.failed.has(h));
        const failedDocId = failedKey ? dedup.failed.get(failedKey) : undefined;
        let docId: string;
        let reused = false;
        if (own) {
          // T-293: stored by the earlier attempt but OCR never finished (pending/error): run it
          // again on the same row, but only if this run wins the claim. A fresh pending row is
          // still being processed by a concurrent delivery, which owns the message status.
          docId = own.id;
          for (const h of hashes) dedup.failed.delete(h);
          if (!(await storage.claimEmailIntakeDocument(docId, normalized.companyId))) {
            contended = true;
            contendedCount++;
            outcomes.push("pending");
            continue;
          }
          reused = true;
        } else if (failedDocId) {
          // A failed row already owns this (company, hash): reuse it rather than insert (the
          // unique key forbids a second row and a migration is out of scope). The conditional
          // reset is the claim: no row back means another run took it.
          docId = failedDocId;
          for (const h of hashes) dedup.failed.delete(h);
          const won = await storage.resetEmailIntakeDocumentForRetry(docId, normalized.companyId, {
            messageId: messageRow.id,
            filename: att.filename,
            mimeType: att.mimeType,
            byteSize: att.byteSize,
            docKind: att.docKind,
          });
          if (!won) {
            contended = true;
            contendedCount++;
            outcomes.push("pending");
            continue;
          }
          reused = true;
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
          uploadedBy: args.uploadedBy ?? matched.firmId,
          deps,
          summary,
          reused,
        });
        outcomes.push(outcome);
        if (outcome === "error") {
          // A failed hash must not block a later copy, even in the same batch.
          const rowHash = own?.sha256 ?? (failedKey ? failedKey : att.sha256);
          for (const h of hashes) dedup.blocking.delete(h);
          dedup.failed.set(rowHash, docId);
        }
      }
      // When every document was left to a live run, that run owns the status; writing here could
      // overwrite its final `done`. Otherwise this run did work, so record the result (a
      // contended document counts as pending, so the message cannot be marked done early).
      if (!contended || outcomes.length > contendedCount) {
        await storage.updateEmailIntakeMessageStatus(
          messageRow.id,
          messageRow.companyId,
          messageStatusFor(outcomes)
        );
      }
      if (contended) {
        // T-293: a document is still claimed by a live delivery. Not ingested, not ignored:
        // deferred, so the webhook answers 503 and the provider retries after the lease.
        summary.messagesDeferred++;
        log.warn(
          { providerMessageId: msg.providerMessageId },
          "intake message has a document in flight elsewhere; deferred for retry"
        );
      } else {
        summary.messagesIngested++;
      }
    } catch (err) {
      // T-293: a permanent input error (4xx DomainError, e.g. FILE_TOO_LARGE) can never succeed on
      // retry, so it is counted apart and the webhook still answers 2xx. Anything else is
      // transient: the message is marked `error`, counted, and the webhook answers 500.
      const permanent = isPermanentError(err);
      if (permanent) summary.messagesRejected++;
      else summary.messagesFailed++;
      log.error(
        { err, providerMessageId: msg.providerMessageId, companyId: matched.companyId, permanent },
        permanent
          ? "intake message rejected: permanent input error"
          : "intake message failed; marked error for retry"
      );
      if (stored) {
        try {
          await storage.updateEmailIntakeMessageStatus(
            stored.id,
            stored.companyId,
            "error",
            errorCode(err)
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

/** Short machine code kept on the message row; the detail stays in the logs. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,59}$/.test(code) ? code : "INTAKE_FAILED";
}

/** Deterministic input errors (validation, oversize): retrying the same payload cannot help. */
function isPermanentError(err: unknown): boolean {
  return err instanceof DomainError && err.httpStatus >= 400 && err.httpStatus < 500;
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
  /** True when the row was claimed from an earlier attempt (resume/retry) rather than just created. */
  reused: boolean;
}): Promise<AttachmentOutcome> {
  const { att, docId, companyId, uploadedBy, deps, summary, reused } = args;
  if (!att.processable) {
    await storage.updateEmailIntakeDocument(docId, { ocrStatus: "skipped" });
    return "done";
  }
  try {
    {
      // T-293: the earlier attempt may have created the receipt and then failed to record it on
      // the document. The receipt carries the content hash, so link it instead of running the
      // autopilot (and possibly posting) a second time. T-307: a receipt stored before hashes
      // were normalised carries the raw-bytes hash, so look under that one too (any run, not
      // only a resume: a re-sent photo must not create a second receipt).
      let existingReceiptId = reused
        ? await storage.getReceiptIdByContentSha256(companyId, att.sha256)
        : undefined;
      if (!existingReceiptId && att.legacySha256) {
        existingReceiptId = await storage.getReceiptIdByContentSha256(companyId, att.legacySha256);
      }
      if (existingReceiptId) {
        await storage.updateEmailIntakeDocument(docId, {
          ocrStatus: "processed",
          receiptId: existingReceiptId,
        });
        return "done";
      }
    }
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
    // A run that outlived the claim lease may have created the receipt while this one was in OCR:
    // the locked create below (reuseExistingByContentSha256) returns that receipt, so the document
    // is linked to it and nothing is posted twice.
    const done = await deps.autopilot(companyId, uploadedBy, {
      ...ocr,
      contentSha256: att.sha256,
      reuseExistingByContentSha256: true,
    });
    await storage.updateEmailIntakeDocument(docId, {
      ocrStatus: "processed",
      receiptId: done.receiptId,
    });
    if (!done.alreadyExisted) {
      summary.receiptsCreated++;
      if (done.autoPosted) summary.autoPosted++;
      if (done.queuedForReview) summary.queuedForReview++;
    }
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
