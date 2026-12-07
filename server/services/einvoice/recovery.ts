/**
 * T-746: the operator's two exits from a needs_link e-invoice (the provider may hold the document
 * and nothing local can tell). Neither transmits anything.
 *
 * - link: the operator supplies the provider's document id. It is checked with a read-only status
 *   lookup on the company's already-configured provider, then adopted through the same guarded path
 *   as an automatic recovery (adoptRecoveredEInvoice).
 * - release: the operator has confirmed with the provider that it does not hold the document. The
 *   document becomes an ordinary failed one and may be sent again.
 */
import { and, eq } from "drizzle-orm";
import { invoices, type Company, type Invoice } from "../../../shared/schema";
import { db } from "../../db";
import { DomainError } from "../../errors";
import { recordAudit } from "../audit.service";
import type { EInvoiceProvider, EInvoiceProviderResult } from "../einvoice-provider";
import { applyTracks } from "./history";
import {
  documentSubmissionMetadata,
  getEInvoiceDocument,
  lockEInvoiceInvoice,
  withSubmissionPatch,
} from "./store";
import { adoptRecoveredEInvoice } from "./workflow";

/** A status answer with one of these codes proves nothing about the document id. */
const UNVERIFIED_LOOKUP_CODES: ReadonlySet<string> = new Set([
  "PROVIDER_DOCUMENT_NOT_FOUND",
  "PROVIDER_ENDPOINT",
  "PROVIDER_AUTH",
  "TRANSPORT_ERROR",
  "PROVIDER_THROTTLED",
]);

function lookupProvesDocument(result: EInvoiceProviderResult | null, id: string): boolean {
  if (!result || result.providerMessageId !== id) return false;
  const code = result.errorCode ?? "";
  if (UNVERIFIED_LOOKUP_CODES.has(code)) return false;
  // A failed answer that names an error is the provider failing, not describing the document.
  return !(result.status === "failed" && code);
}

/**
 * Link a needs_link document to the provider document id the operator supplies. Read-only toward
 * the provider (one status GET); the local adoption keeps every guard of an automatic recovery.
 */
export async function linkEInvoiceToProviderDocument(args: {
  invoice: Invoice;
  company: Company;
  provider: EInvoiceProvider;
  providerMessageId: string;
  actorId: string;
}) {
  const { invoice, provider, actorId } = args;
  const id = args.providerMessageId.trim();
  const document = await getEInvoiceDocument(invoice.companyId, invoice.id);
  if (!document || document.deliveryStatus !== "needs_link") {
    throw new DomainError("EINVOICE_NOT_NEEDS_LINK", 409);
  }
  const looked = await provider
    .getStatus(id, { documentType: document.documentType })
    .catch(() => null);
  if (!lookupProvesDocument(looked, id)) {
    throw new DomainError("EINVOICE_LINK_NOT_VERIFIED", 422);
  }
  const adopted = await adoptRecoveredEInvoice({
    invoice,
    document,
    provider,
    result: looked!,
    actorId,
  });
  if (!adopted) throw new DomainError("EINVOICE_LINK_REJECTED", 409);
  return adopted;
}

/**
 * Release a needs_link document for resending after the operator confirmed with the provider that
 * it does not hold it. Under the invoice row lock: delivery_failed, the "may have landed" flag and
 * the not-found counter cleared, any stale provider id moved to previousProviderMessageId.
 */
export async function releaseEInvoiceForResend(args: {
  invoice: Pick<Invoice, "id" | "companyId">;
  actorId: string;
  now?: Date;
}) {
  const now = args.now ?? new Date();
  return db.transaction(async (tx) => {
    const fresh = await lockEInvoiceInvoice(args.invoice.companyId, args.invoice.id, tx);
    if (!fresh) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
    const doc = await getEInvoiceDocument(fresh.companyId, fresh.id, tx, "update");
    if (!doc || doc.deliveryStatus !== "needs_link") {
      throw new DomainError("EINVOICE_NOT_NEEDS_LINK", 409);
    }
    const metadata = documentSubmissionMetadata(doc);
    const stale = doc.providerMessageId ?? fresh.einvoiceProviderMessageId ?? null;
    const previous = stale ?? metadata?.previousProviderMessageId ?? null;
    const released = await applyTracks(
      fresh.companyId,
      fresh.id,
      {
        delivery: "delivery_failed",
        errorCode: "EINVOICE_RELEASED_FOR_RESEND",
        errorMessage: null,
        providerStatus: null,
      },
      {
        source: "user",
        now,
        document: {
          status: "failed",
          providerMessageId: null,
          nextRetryAt: null,
          submitClaimedAt: null,
          lastError: null,
          rejectionReasons: null,
          validation: withSubmissionPatch(doc, {
            mayHaveLanded: false,
            notFoundPolls: 0,
            previousProviderMessageId: previous,
          }),
        },
      },
      tx
    );
    await tx
      .update(invoices)
      .set({
        einvoiceStatus: "failed",
        einvoiceProviderMessageId: null,
        einvoiceSubmittedAt: null,
        einvoiceStatusDetail: null,
      })
      .where(and(eq(invoices.companyId, fresh.companyId), eq(invoices.id, fresh.id)));
    await recordAudit({
      userId: args.actorId,
      companyId: fresh.companyId,
      action: "invoice.einvoice_released_for_resend",
      entityType: "invoice",
      entityId: fresh.id,
      before: {
        delivery: doc.deliveryStatus,
        errorCode: doc.lastErrorCode,
        providerMessageId: stale,
        mayHaveLanded: metadata?.mayHaveLanded === true,
      },
      after: {
        delivery: released.deliveryStatus,
        errorCode: released.lastErrorCode,
        previousProviderMessageId: previous,
        mayHaveLanded: false,
      },
      tx,
    });
    return released;
  });
}
