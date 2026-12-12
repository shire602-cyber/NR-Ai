import { MAX_UPLOAD_BYTES } from "../../shared/upload-limits";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { storage } from "../storage";
import { db } from "../db";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import {
  assertScopedCompanyPermission,
  requireScopedCompanyPermission,
} from "../middleware/companyRolePolicy";
import { strictBody } from "../http/strict-body";
import type { Permission } from "../../shared/permissions";
import { scopedGet } from "../tenancy";
import {
  cashSaleEInvoiceBuyerSchema,
  eInvoiceTransactionSchema,
  normalizeEInvoiceTransaction,
  parseEInvoiceTransaction,
  type CashSaleEInvoiceBuyer,
  type EInvoiceTransactionBody,
} from "../../shared/validators/sales-documents";
import { DomainError } from "../errors";
import {
  customerContacts,
  einvoiceBuyerEndpoints,
  invoiceLines,
  invoices,
  type Company,
  type Invoice,
} from "../../shared/schema";
import { toAsciiDigits } from "../../shared/arabic-text";
import { getCapability } from "../../shared/capabilities";
import { EINVOICE_SETTINGS_PAYMENT_MEANS_CODES } from "../../shared/einvoice-payment-means";
import { zDate, zIbanAE, zText, zUuid } from "../../shared/validators/primitives";
import { preflightEInvoice } from "../services/einvoice-submit.service";
import { EInvoiceProviderError, type EInvoiceProvider } from "../services/einvoice-provider";
import {
  companyProviderHealth,
  getCompanyEInvoiceProvider,
} from "../services/einvoice/providers/company-provider";
import { providerCallbackUrl } from "../services/einvoice/providers/callback-url";
import { recordAudit } from "../services/audit.service";
import { createLogger } from "../config/logger";
import { findInvoiceForUser } from "./invoices.routes";
import { registerJob, listJobs } from "../platform/job-registry";
import {
  EINVOICE_NOT_REQUIRED,
  EINVOICE_NOT_REQUIRED_MESSAGE,
  isB2cCashSale,
  canRemediateCashSaleBuyer,
  canEditEInvoiceTransaction,
} from "../services/einvoice/applicability";
import { loadEInvoiceContext } from "../services/einvoice/context";
import {
  artefactStatus,
  summariseValidation,
  validateEInvoiceXml,
} from "../services/einvoice/validate";
import {
  getArchiveEntry,
  cancelRefusal,
  hasProviderId,
  getEInvoiceDocument,
  documentProviderEnvironment,
  listArchive,
  listEInvoiceDocuments,
  listInboundDocuments,
  listInboundVendorCredits,
  lockEInvoiceInvoice,
  submissionMayHaveLanded,
  submissionProviderPin,
  submissionTriedProvider,
  upsertBuyerEndpoint,
  upsertEInvoiceDocument,
} from "../services/einvoice/store";
import { EINVOICE_TIMELINE } from "../services/einvoice/scope";
import { resolvedEinvoicingScope } from "../services/einvoice/band-resolver";
import { listCompliancePills } from "../services/einvoice/compliance-pills";
import { computeEInvoiceReadiness } from "../services/einvoice/readiness";
import { currentOnboardingEntity, getLegalEntity } from "../services/einvoice/legal-entities";
import {
  archivedEInvoiceXmlForDownload,
  confirmLegacyEInvoiceEnvironment,
  needsLegacySubmissionRecovery,
} from "../services/einvoice/legacy-tracking";
import {
  INBOUND_SIGNATURE_HEADER,
  INBOUND_TIMESTAMP_HEADER,
  inboundWebhookSecret,
  processInboundEInvoice,
  verifyInboundSignature,
} from "../services/einvoice/inbound";
import {
  cancelAndPersist,
  canRecoverAcubeSubmission,
  recoverAcubeSubmission,
  refreshAndPersist,
  runEInvoiceRetries,
  enqueueEInvoiceSubmission,
} from "../services/einvoice/workflow";
import {
  invoiceReportingDeadline,
  invoiceIntraGroup,
  invoiceReportingRequired,
  projectInvoiceTracks,
  reportingBuyerContact,
  reportingInvoiceColumns,
} from "../services/einvoice/reporting";
import { einvoiceStatusView, projectEInvoiceDocument } from "../services/einvoice/status-view";
import { applyTracks, recordValidationEvent } from "../services/einvoice/history";
import { isUnregisteredProvider, requiresNewDocument } from "../services/einvoice/tracks";
import {
  assertOperatorRecoverySupported,
  linkEInvoiceToProviderDocument,
  releaseEInvoiceForResend,
} from "../services/einvoice/recovery";
import {
  linkEInvoiceBody,
  releaseEInvoiceBody,
  type LinkEInvoiceBody,
} from "../../shared/validators/einvoice-recovery";
import { runProviderEvents, runProviderPoll } from "../services/einvoice/provider-events";
import {
  LEGAL_ID_TYPES,
  PEPPOL_SCHEME_UAE_TIN,
  isUaeTin,
  tinFromTrn,
  uaePeppolEndpointIssue,
} from "../services/einvoice/pint-ae-codes";

import { loadIntraGroupResolver } from "../services/einvoice/tax-group";
import { effectiveTin } from "../../shared/validators/einvoice-identity";

const log = createLogger("einvoice");

const userOf = (req: Request): string => (req as Request & { user: { id: string } }).user.id;

/** The body after `strictBody(schema)` replaced it with the parsed, canonical value. */
function validated<T>(req: Request): T {
  return req.body as T;
}

async function activeProvider(
  companyId: string,
  document?: Awaited<ReturnType<typeof getEInvoiceDocument>> | null
): Promise<EInvoiceProvider> {
  try {
    if (document !== undefined) {
      const environment = document ? documentProviderEnvironment(document) : null;
      if (!document?.provider || !environment) {
        throw new EInvoiceProviderError(
          "EINVOICE_PROVIDER_NOT_CONFIGURED",
          "The provider environment for this document needs to be confirmed before tracking it."
        );
      }
      return await getCompanyEInvoiceProvider(companyId, {
        provider: document.provider,
        environment,
      });
    }
    return await getCompanyEInvoiceProvider(companyId);
  } catch (err) {
    if (!(err instanceof EInvoiceProviderError)) throw err;
    throw new DomainError(err.code, err.status, undefined, err.message);
  }
}

function providerForSubmission(
  invoice: Invoice,
  company: Company,
  doc: Awaited<ReturnType<typeof getEInvoiceDocument>>
) {
  if (needsLegacySubmissionRecovery(invoice, doc)) {
    throw new DomainError("EINVOICE_ALREADY_SUBMITTED", 409);
  }
  if (
    submissionTriedProvider(doc) &&
    (isUnregisteredProvider(doc?.provider) || doc?.provider !== company.einvoicePartner) &&
    !invoice.einvoiceProviderMessageId &&
    !doc?.providerMessageId &&
    doc?.deliveryStatus !== "needs_link"
  ) {
    // A provider removed from the build cannot be "restored": say so, and point to reconciliation.
    if (isUnregisteredProvider(doc?.provider)) {
      throw new DomainError(
        "EINVOICE_PROVIDER_REMOVED",
        409,
        undefined,
        "A submission of this document was attempted through an e-invoicing provider that is no longer supported. It needs manual reconciliation: contact support."
      );
    }
    throw new DomainError(
      "EINVOICE_RETRY_PROVIDER_CHANGED",
      409,
      undefined,
      "Restore the original e-invoicing provider connection before retrying this invoice."
    );
  }
  return activeProvider(company.id, submissionProviderPin(invoice, doc));
}

function genericNotFound() {
  return new DomainError("NOT_FOUND", 404, undefined, "Not found");
}

async function loadInvoiceAndCompany(
  req: Request
): Promise<{ invoice: Invoice; company: Company }> {
  // Missing and unreachable invoices answer the same generic body the central resolver gives a
  // missing id, so a bypass actor cannot tell the two apart (T-198).
  const invoice = await findInvoiceForUser(userOf(req), req.params.id);
  if (!invoice) throw genericNotFound();
  try {
    // NOT_FOUND mapping below is defence in depth: findInvoiceForUser already checks hasCompanyAccess.
    await assertScopedCompanyPermission(req.user, invoice.companyId, "reports.read");
  } catch (err) {
    if (
      err instanceof DomainError &&
      (err.code === "COMPANY_ACCESS_DENIED" || err.code === "NOT_FOUND")
    ) {
      throw genericNotFound();
    }
    throw err;
  }
  const company = await storage.getCompany(invoice.companyId);
  if (!company) throw genericNotFound();
  return { invoice, company };
}

/**
 * Reachability (and optional permission) guard for the invoice e-invoice routes. It must run
 * before strictBody: otherwise an invalid body answers 400 for another tenant's invoice while a
 * valid one answers 404/403, which tells a bypass actor the invoice exists (T-193).
 */
function requireInvoiceEInvoiceAccess(permission?: Permission) {
  return asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
    // The central policy skips this family for bypass actors and answers a missing invoice with
    // the generic NOT_FOUND body; an unreachable existing invoice must answer the same.
    const { company } = await loadInvoiceAndCompany(req);
    if (permission) await assertScopedCompanyPermission(req.user, company.id, permission);
    next();
  });
}

// ─── Validators ─────────────────────────────────────────────────────────

const LEGAL_ID_TYPE_CODES = Object.keys(LEGAL_ID_TYPES) as [string, ...string[]];

const peppolSchemeInput = z
  .string()
  .transform(toAsciiDigits)
  .pipe(z.string().regex(/^\d{4}$/, "Scheme must be a 4-digit ISO 6523 ICD"))
  .nullable()
  .optional();

function normalizePeppolParticipantId(
  id: string | null | undefined,
  scheme: string | null | undefined
) {
  return id && (scheme ?? PEPPOL_SCHEME_UAE_TIN) === PEPPOL_SCHEME_UAE_TIN ? toAsciiDigits(id) : id;
}

const settingsBody = z
  .object({
    peppolParticipantId: zText(64).nullable().optional(),
    peppolScheme: peppolSchemeInput,
    tradeLicenceNo: zText(64).nullable().optional(),
    tradeLicenceAuthority: zText(200).nullable().optional(),
    einvoicePayeeIban: zIbanAE.nullable().optional(),
    einvoicePaymentMeansCode: z.enum(EINVOICE_SETTINGS_PAYMENT_MEANS_CODES).nullable().optional(),
    einvoiceScope: z.enum(["b2b", "b2g", "b2b_b2g", "none"]).nullable().optional(),
    einvoiceTurnoverBand: z.enum(["large", "standard", "government"]).nullable().optional(),
    einvoiceGoLiveDate: zDate.nullable().optional(),
  })
  .strict()
  .transform((v) => ({
    ...v,
    peppolParticipantId: normalizePeppolParticipantId(v.peppolParticipantId, v.peppolScheme),
  }))
  .superRefine((v, ctx) => {
    const scheme = v.peppolScheme ?? PEPPOL_SCHEME_UAE_TIN;
    if (
      v.peppolParticipantId &&
      scheme === PEPPOL_SCHEME_UAE_TIN &&
      !isUaeTin(v.peppolParticipantId)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["peppolParticipantId"],
        message: "Under scheme 0235 the participant id is the 10-digit TIN starting with 1",
      });
    }
  });
type SettingsBody = z.output<typeof settingsBody>;

const buyerEndpointBody = z
  .object({
    participantId: zText(64).nullable().optional(),
    scheme: peppolSchemeInput,
    legalId: zText(64).nullable().optional(),
    legalIdType: z.enum(LEGAL_ID_TYPE_CODES).nullable().optional(),
    legalAuthority: zText(200).nullable().optional(),
  })
  .strict();
type BuyerEndpointBody = z.output<typeof buyerEndpointBody>;

const cancelBody = z.object({ reason: zText(500, { min: 3 }) }).strict();

async function settingsView(company: Company) {
  const c = company as Company & Record<string, unknown>;
  const asp = getCapability("einvoicing_asp", {});
  const health = await companyProviderHealth(company);
  const configured = health.status === "configured";
  const legalEntity =
    configured && health.chosenProvider && health.environment
      ? currentOnboardingEntity(
          company,
          await getLegalEntity(company.id, health.chosenProvider, health.environment),
          health.chosenProvider,
          health.environment
        )
      : null;
  const secret = inboundWebhookSecret();
  const scope = await resolvedEinvoicingScope(c);
  return {
    companyId: company.id,
    identity: {
      legalName: company.legalName || company.name,
      trn: company.trnVatNumber,
      addressStreet: company.addressStreet || company.businessAddress,
      addressCity: company.addressCity,
      emirate: company.emirate,
      peppolParticipantId: c.peppolParticipantId ?? null,
      peppolScheme: c.peppolScheme ?? null,
      // WQ5: the stored TIN, else the CT TRN's (then the VAT TRN's) first 10 digits.
      participantIdFallback: effectiveTin(company) ?? tinFromTrn(company.trnVatNumber),
      tradeLicenceNo: c.tradeLicenceNo ?? null,
      tradeLicenceAuthority: c.tradeLicenceAuthority ?? null,
      einvoicePayeeIban: c.einvoicePayeeIban ?? null,
      einvoicePaymentMeansCode: c.einvoicePaymentMeansCode ?? null,
    },
    scope: {
      ...scope,
      timeline: EINVOICE_TIMELINE,
    },
    // T-1012: the one band every screen shows (read-only; the resolver is the single rule).
    // A band that is not stored is only a suggestion: mandate, go-live and readiness use the stored band.
    effectiveBand: scope.band ?? scope.suggestedBand,
    effectiveBandSource: scope.bandSource,
    asp: {
      capability: {
        ...asp,
        status: configured
          ? health.environment === "production"
            ? "live"
            : "sandbox"
          : asp.status,
      },
      configured,
      connected: !!legalEntity?.legalEntityId?.trim() && legalEntity.status === "active",
      provider: {
        name: health.chosenProvider,
        environment: health.environment,
        capabilities:
          configured && health.chosenProvider && health.environment
            ? (
                await getCompanyEInvoiceProvider(company.id, {
                  provider: health.chosenProvider,
                  environment: health.environment,
                })
              ).capabilities
            : null,
        error: configured ? null : "EINVOICE_PROVIDER_NOT_CONFIGURED",
      },
    },
    inbound: {
      enabled: secret !== null,
      endpoint: `/api/webhooks/einvoice/${company.id}/inbound`,
      providerCallbackUrl:
        configured && health.chosenProvider && health.environment
          ? providerCallbackUrl(health.chosenProvider, health.environment, company.id)
          : null,
      signatureHeader: INBOUND_SIGNATURE_HEADER,
      timestampHeader: INBOUND_TIMESTAMP_HEADER,
    },
    validation: artefactStatus(),
  };
}

export function registerEInvoiceRoutes(app: Express) {
  if (!listJobs().some((j) => j.name === "einvoice.retry")) {
    registerJob({
      name: "einvoice.retry",
      cron: "* * * * *",
      description: "Send queued e-invoices and retry transport failures with backoff",
      run: async () => {
        await runEInvoiceRetries();
      },
    });
  }

  // =====================================
  // E-Invoicing (PINT AE / UBL 2.1)
  // =====================================

  // Pre-submission validation (G7): the fix-it list on the stored data, plus the
  // same three-layer XSD / PINT AE schematron / rule validation generate-einvoice
  // runs, on a dry-run document built from the current data (nothing is stored).
  // `valid: true` here means generate-einvoice would accept the invoice.
  app.get(
    "/api/invoices/:id/einvoice/validate",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      const lines = await storage.getInvoiceLinesByInvoiceId(invoice.id);
      const ctx = await loadEInvoiceContext(invoice, company, lines);
      // X6a: the same preflight generate-einvoice runs (one rule set, see preflightEInvoice).
      const pre = await preflightEInvoice(invoice, lines, company, ctx, {
        uuid: invoice.einvoiceUuid ?? undefined,
      });
      if (!pre.applicable)
        return res.json({
          applicable: false,
          valid: false,
          issues: [],
          document: null,
          stored: null,
          taxExchangeRate: null,
        });
      const issues: Array<{
        field: string;
        message: string;
        code?: string;
        ruleId?: string;
        layer?: string;
      }> = [...pre.issues];
      const document = pre.validation;
      if (document) {
        if (!document.xsd.available || !document.schematron.available) {
          issues.push({
            field: "document.validation",
            code: "EINVOICE_VALIDATION_UNAVAILABLE",
            message: "PINT AE validation is temporarily unavailable.",
          });
        }
        for (const layer of ["xsd", "schematron", "rules"] as const) {
          for (const e of document[layer].errors) {
            issues.push({
              field: `document.${layer}`,
              message: `${e.id}: ${e.message}`,
              ruleId: e.id,
              layer,
            });
          }
        }
      }
      const stored = invoice.einvoiceXml
        ? summariseValidation(await validateEInvoiceXml(invoice.einvoiceXml))
        : null;
      res.json({
        applicable: true,
        valid: pre.valid && issues.length === 0,
        issues,
        document,
        stored,
        // The document-to-AED rate the XML will carry and where it came from (null for AED).
        taxExchangeRate: ctx.options?.taxExchangeRate
          ? {
              rate: ctx.options.taxExchangeRate,
              source: ctx.options.taxExchangeRateSource ?? null,
            }
          : null,
      });
    })
  );

  app.post(
    "/api/invoices/:id/generate-einvoice",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice: owned, company } = await loadInvoiceAndCompany(req);
      const pre = await db.transaction(async (tx) => {
        const invoice = await lockEInvoiceInvoice(company.id, owned.id, tx);
        if (!invoice) throw genericNotFound();
        const prior = await getEInvoiceDocument(company.id, invoice.id, tx);
        if (
          ["queued", "submitted", "accepted", "cleared"].includes(invoice.einvoiceStatus ?? "") ||
          prior?.providerMessageId ||
          invoice.einvoiceProviderMessageId ||
          submissionTriedProvider(prior) ||
          submissionMayHaveLanded(prior) ||
          (prior?.attempts ?? 0) > 0 ||
          needsLegacySubmissionRecovery(invoice, prior) ||
          prior?.deliveryStatus === "needs_link" ||
          prior?.submitClaimedAt ||
          prior?.nextRetryAt
        ) {
          throw new DomainError(
            "EINVOICE_ALREADY_SUBMITTED",
            409,
            undefined,
            "This e-invoice already has a submission record. Open its status to view the available actions."
          );
        }
        const lines = await tx
          .select()
          .from(invoiceLines)
          .where(eq(invoiceLines.invoiceId, invoice.id));
        const ctx = await loadEInvoiceContext(invoice, company, lines, tx);
        const result = await preflightEInvoice(invoice, lines, company, ctx, {
          uuid: invoice.einvoiceUuid ?? undefined,
        });
        if (!result.built || !result.validation?.valid || result.issues.length) return result;

        const { xml, uuid, hash, documentType } = result.built;
        const now = new Date();
        const generated = { ...invoice, einvoiceXml: xml };
        const intraGroup = invoiceIntraGroup(
          await loadIntraGroupResolver(company.id, tx),
          generated
        );
        const required = invoiceReportingRequired(
          generated,
          company,
          now,
          generated.customerTrn,
          undefined,
          intraGroup
        );
        await tx
          .update(invoices)
          .set({
            einvoiceUuid: uuid,
            einvoiceXml: xml,
            einvoiceHash: hash,
            einvoiceStatus: "generated",
          })
          .where(and(eq(invoices.id, invoice.id), eq(invoices.companyId, company.id)));
        await upsertEInvoiceDocument(
          company.id,
          invoice.id,
          {
            status: "generated",
            uuid,
            xmlHash: hash,
            documentType,
            validation: {
              ...result.validation,
              submission: {
                reportingRequired: required,
                // Auditable outcome: why no reporting deadline exists (voluntary issuance still applies).
                ...(intraGroup?.sameGroup && !required
                  ? { reportingExclusion: { reason: "intra_group", groupTrn: intraGroup.groupTrn } }
                  : {}),
              },
            },
            validatedAt: now,
            lastError: null,
            rejectionReasons: null,
            nextRetryAt: null,
          },
          tx
        );
        await recordValidationEvent(company.id, invoice.id, true, { source: "user", now }, tx);
        await applyTracks(
          company.id,
          invoice.id,
          {
            delivery: "validated",
            reporting: required ? "pending" : "not_required",
            reportBy: required ? invoiceReportingDeadline(generated) : null,
            errorCode: null,
          },
          { source: "user", now },
          tx
        );
        return result;
      });
      if (!pre.applicable)
        throw new DomainError(EINVOICE_NOT_REQUIRED, 409, undefined, EINVOICE_NOT_REQUIRED_MESSAGE);
      if (pre.issues.length > 0 || !pre.built || !pre.validation) {
        return res.status(422).json({
          message: "Invoice is not e-invoicing ready",
          code: "EINVOICE_VALIDATION_FAILED",
          issues: pre.issues,
        });
      }
      if (!pre.validation.valid) {
        return res.status(422).json({
          message: "The generated e-invoice failed PINT AE validation",
          code: "EINVOICE_SCHEMA_INVALID",
          validation: pre.validation,
        });
      }
      const { uuid, hash, documentType } = pre.built;
      log.info({ id: owned.id, uuid }, "Generated e-invoice");
      res.json({ uuid, hash, status: "generated", documentType, validation: pre.validation });
    })
  );

  app.get(
    "/api/invoices/:id/einvoice-xml",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice } = await loadInvoiceAndCompany(req);
      const xml = await archivedEInvoiceXmlForDownload(invoice);
      if (!xml) {
        return res.status(404).json({
          message: "E-invoice has not been generated for this invoice",
          code: "EINVOICE_NOT_GENERATED",
        });
      }
      res.set("Content-Type", "application/xml");
      res.set("Content-Disposition", `attachment; filename="einvoice-${invoice.number}.xml"`);
      res.send(xml);
    })
  );

  app.get(
    "/api/invoices/:id/einvoice/status",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      // E1: two tracks, checklist, rejection state and history (status-view.ts).
      res.json(await einvoiceStatusView(invoice, company));
    })
  );

  // E1 "Fix and resubmit": regenerate the XML from the corrected invoice (same e-invoice
  // UUID) and hand it to the provider again. Only after a rejection or a delivery failure.
  app.post(
    "/api/invoices/:id/einvoice/resubmit",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      await assertScopedCompanyPermission(req.user, company.id, "tax.submit");
      const doc = await getEInvoiceDocument(company.id, invoice.id);
      const legacy = invoice.einvoiceStatus ?? "not_generated";
      const delivery = doc?.deliveryStatus ?? null;
      if (
        !["queued", "rejected", "failed"].includes(legacy) &&
        !["rejected", "delivery_failed"].includes(delivery ?? "")
      ) {
        throw new DomainError(
          "EINVOICE_NOT_RESUBMITTABLE",
          409,
          { status: legacy, delivery },
          "Only a rejected or failed e-invoice can be resubmitted."
        );
      }
      if (requiresNewDocument(doc)) {
        throw new DomainError(
          "EINVOICE_NEW_DOCUMENT_REQUIRED",
          409,
          { lastErrorCode: doc?.lastErrorCode ?? null },
          "This invoice number cannot be sent again."
        );
      }
      const provider = await providerForSubmission(invoice, company, doc);
      const result = await enqueueEInvoiceSubmission({
        invoice,
        company,
        provider,
        regenerate: true,
        actorId: userOf(req),
      });
      if (!result.ok) {
        return res.status(result.status).json({
          message: result.message,
          code: result.code,
          state: result.state,
          issues: "issues" in result ? result.issues : undefined,
          validation: "validation" in result ? result.validation : undefined,
        });
      }
      res
        .status(202)
        .json(
          await einvoiceStatusView((await storage.getInvoice(invoice.id, company.id))!, company)
        );
    })
  );

  // Submit the e-invoice to the active ASP (provider-agnostic).
  app.post(
    "/api/invoices/:id/einvoice/submit",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      await assertScopedCompanyPermission(req.user, company.id, "tax.submit");
      if (isB2cCashSale(invoice)) {
        throw new DomainError(EINVOICE_NOT_REQUIRED, 409, undefined, EINVOICE_NOT_REQUIRED_MESSAGE);
      }
      const prior = await getEInvoiceDocument(company.id, invoice.id);
      const provider = await providerForSubmission(invoice, company, prior);
      const result = await enqueueEInvoiceSubmission({
        invoice,
        company,
        provider,
        actorId: userOf(req),
      });
      if (!result.ok) {
        return res.status(result.status).json({
          message: result.message,
          code: result.code,
          state: result.state,
          issues: result.issues,
          validation: result.validation,
        });
      }
      res.status(202).json({
        status: "queued",
        provider: provider.name,
        environment: provider.environment,
        providerMessageId: result.providerMessageId,
        attempts: result.documentRow.attempts,
        nextRetryAt: result.documentRow.nextRetryAt,
        reasons: result.documentRow.rejectionReasons,
      });
    })
  );

  // Poll the ASP for the latest status.
  app.post(
    "/api/invoices/:id/einvoice/confirm-environment",
    authMiddleware,
    requireCustomer,
    requireInvoiceEInvoiceAccess("tax.submit"),
    strictBody(
      z
        .object({
          environment: z.enum(["sandbox", "production"]),
          documentId: z
            .string()
            .trim()
            .min(6)
            .max(64)
            .regex(/^[A-Za-z0-9_-]+$/)
            .optional(),
        })
        .strict()
    ),
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      await assertScopedCompanyPermission(req.user, company.id, "tax.submit");
      const { environment, documentId } = validated<{
        environment: "sandbox" | "production";
        documentId?: string;
      }>(req);
      res.json(
        await confirmLegacyEInvoiceEnvironment({
          invoice,
          company,
          actorId: userOf(req),
          environment,
          documentId,
        })
      );
    })
  );

  app.post(
    "/api/invoices/:id/einvoice/refresh-status",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      const document = await getEInvoiceDocument(company.id, invoice.id);
      if (!invoice.einvoiceProviderMessageId) {
        if (
          document &&
          documentProviderEnvironment(document) &&
          !needsLegacySubmissionRecovery(invoice, document) &&
          canRecoverAcubeSubmission(invoice, document)
        ) {
          const provider = await activeProvider(company.id, document);
          const recovered = await recoverAcubeSubmission(invoice, document, provider);
          if (recovered)
            return res.json({
              status: recovered.update.einvoiceStatus,
              detail: recovered.update.einvoiceStatusDetail ?? null,
              reasons: recovered.documentRow.rejectionReasons,
              providerMessageId: recovered.providerMessageId,
            });
        }
        const current = await storage.getInvoice(invoice.id, company.id);
        return res.json({
          status: current?.einvoiceStatus ?? invoice.einvoiceStatus,
          detail: null,
          reasons: null,
        });
      }
      const provider = await activeProvider(company.id, document ?? null);
      const result = await refreshAndPersist({ invoice, company, provider });
      if (!result.ok) {
        return res.status(result.status).json({ message: result.message, code: result.code });
      }
      res.json({
        status: result.update.einvoiceStatus,
        detail: result.update.einvoiceStatusDetail ?? null,
        reasons: result.documentRow.rejectionReasons,
      });
    })
  );

  // T-746: operator exit from needs_link, 1 of 2. Link the provider's own document id. The id is
  // checked with one read-only status lookup on the pinned provider; nothing is transmitted.
  app.post(
    "/api/invoices/:id/einvoice/link",
    authMiddleware,
    requireCustomer,
    requireInvoiceEInvoiceAccess("tax.submit"),
    strictBody(linkEInvoiceBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      await assertScopedCompanyPermission(req.user, company.id, "tax.submit");
      const { providerMessageId } = validated<LinkEInvoiceBody>(req);
      const document = await getEInvoiceDocument(company.id, invoice.id);
      if (document?.deliveryStatus !== "needs_link") {
        throw new DomainError("EINVOICE_NOT_NEEDS_LINK", 409);
      }
      assertOperatorRecoverySupported(document);
      const provider = await activeProvider(company.id, document);
      await linkEInvoiceToProviderDocument({
        invoice,
        company,
        provider,
        providerMessageId,
        actorId: userOf(req),
      });
      res.json(
        await einvoiceStatusView((await storage.getInvoice(invoice.id, company.id))!, company)
      );
    })
  );

  // T-746: operator exit from needs_link, 2 of 2. The operator confirmed with the provider that it
  // does not hold the document, so it may be sent again. Sends nothing itself.
  app.post(
    "/api/invoices/:id/einvoice/release",
    authMiddleware,
    requireCustomer,
    requireInvoiceEInvoiceAccess("tax.submit"),
    strictBody(releaseEInvoiceBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      await assertScopedCompanyPermission(req.user, company.id, "tax.submit");
      await releaseEInvoiceForResend({ invoice, actorId: userOf(req) });
      res.json(
        await einvoiceStatusView((await storage.getInvoice(invoice.id, company.id))!, company)
      );
    })
  );

  // Withdraw a document before clearance (cleared invoices need a credit note).
  app.post(
    "/api/invoices/:id/einvoice/cancel",
    authMiddleware,
    requireCustomer,
    requireInvoiceEInvoiceAccess(),
    strictBody(cancelBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice, company } = await loadInvoiceAndCompany(req);
      const { reason } = validated<z.output<typeof cancelBody>>(req);
      const document = await getEInvoiceDocument(company.id, invoice.id);
      // T-358: one ordered refusal, before resolving a provider (the ASP may hold the document).
      const refusal = cancelRefusal(
        invoice,
        document,
        needsLegacySubmissionRecovery(invoice, document)
      );
      if (refusal) throw new DomainError(refusal.code, refusal.status, undefined, refusal.message);
      const provider = await activeProvider(
        company.id,
        hasProviderId(invoice.einvoiceProviderMessageId, document) ? (document ?? null) : undefined
      );
      const result = await cancelAndPersist({ invoice, company, provider, reason });
      if (!result.ok) {
        return res.status(result.status).json({ message: result.message, code: result.code });
      }
      await recordAudit({
        userId: userOf(req),
        companyId: invoice.companyId,
        action: "invoice.einvoice_cancel",
        entityType: "invoice",
        entityId: invoice.id,
        after: { reason, provider: provider.name },
        req,
      });
      res.json({ status: "cancelled" });
    })
  );

  // ─── Company-level settings, documents, archive, inbound ─────────────

  app.get(
    "/api/companies/:companyId/einvoicing/settings",
    authMiddleware,
    requireScopedCompanyPermission("reports.read"),
    asyncHandler(async (req: Request, res: Response) => {
      const company = await storage.getCompany(req.params.companyId);
      if (!company) throw new DomainError("COMPANY_NOT_FOUND", 404);
      res.json(await settingsView(company));
    })
  );

  app.put(
    "/api/companies/:companyId/einvoicing/settings",
    authMiddleware,
    requireScopedCompanyPermission("settings.company"),
    strictBody(settingsBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const body = validated<SettingsBody>(req);
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(body)) if (v !== undefined) patch[k] = v;
      const updated = await storage.updateCompany(companyId, patch);
      if (!updated) throw new DomainError("COMPANY_NOT_FOUND", 404);
      await recordAudit({
        userId: userOf(req),
        companyId,
        action: "company.einvoicing_settings",
        entityType: "company",
        entityId: companyId,
        after: patch,
        req,
      });
      res.json(await settingsView(updated));
    })
  );

  app.get(
    "/api/companies/:companyId/einvoicing/documents",
    authMiddleware,
    requireScopedCompanyPermission("reports.read"),
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = req.params.companyId;
      const [company, rows] = await Promise.all([
        storage.getCompany(companyId),
        listEInvoiceDocuments(companyId),
      ]);
      if (!company) throw new DomainError("COMPANY_NOT_FOUND", 404);
      if (!rows.length) return res.json({ items: [] });
      const source = await db
        .select({
          invoice: {
            ...reportingInvoiceColumns,
            number: invoices.number,
            customerName: invoices.customerName,
          },
          linkedBuyerTrn: customerContacts.trnNumber,
          endpointId: einvoiceBuyerEndpoints.participantId,
          endpointScheme: einvoiceBuyerEndpoints.scheme,
        })
        .from(invoices)
        .leftJoin(
          customerContacts,
          and(
            eq(customerContacts.id, reportingBuyerContact),
            eq(customerContacts.companyId, invoices.companyId)
          )
        )
        .leftJoin(
          einvoiceBuyerEndpoints,
          and(
            eq(einvoiceBuyerEndpoints.companyId, invoices.companyId),
            eq(einvoiceBuyerEndpoints.contactId, customerContacts.id)
          )
        )
        .where(
          and(
            eq(invoices.companyId, companyId),
            inArray(
              invoices.id,
              rows.map((row) => row.invoiceId)
            )
          )
        );
      const byInvoice = new Map(source.map((row) => [row.invoice.id, row]));
      const intraGroupResolver = await loadIntraGroupResolver(companyId);
      const now = new Date();
      res.json({
        items: rows.map((doc) => {
          const source = byInvoice.get(doc.invoiceId);
          const invoice = source?.invoice;
          const tracks = projectInvoiceTracks(
            invoice,
            doc,
            company,
            now,
            invoice?.einvoiceBuyerContactId
              ? source?.linkedBuyerTrn
              : invoice?.customerTrn || source?.linkedBuyerTrn,
            source,
            intraGroupResolver
          );
          return {
            ...projectEInvoiceDocument(doc, tracks),
            invoiceNumber: invoice?.number ?? null,
            customerName: invoice?.customerName ?? null,
          };
        }),
      });
    })
  );

  // X6d: company-level readiness checklist (dashboard card and onboarding).
  app.get(
    "/api/companies/:companyId/einvoicing/readiness",
    authMiddleware,
    requireScopedCompanyPermission("reports.read"),
    asyncHandler(async (req: Request, res: Response) => {
      const company = await storage.getCompany(req.params.companyId);
      if (!company) throw new DomainError("COMPANY_NOT_FOUND", 404);
      res.json(await computeEInvoiceReadiness(company));
    })
  );

  // X6d: scoped evidence for the exact invoice rows requested by the list.
  app.get(
    "/api/companies/:companyId/einvoicing/compliance",
    authMiddleware,
    requireScopedCompanyPermission("reports.read"),
    asyncHandler(async (req: Request, res: Response) => {
      const company = await storage.getCompany(req.params.companyId);
      if (!company) throw new DomainError("COMPANY_NOT_FOUND", 404);
      const requested = req.query.invoiceIds;
      if (requested === undefined) return res.json(await listCompliancePills(company));
      const ids = z
        .array(zUuid)
        .min(1)
        .max(100)
        .safeParse(typeof requested === "string" ? requested.split(",") : requested);
      if (!ids.success) throw new DomainError("VALIDATION_ERROR", 400);
      res.json(await listCompliancePills(company, new Date(), ids.data));
    })
  );

  app.get(
    "/api/companies/:companyId/einvoicing/archive",
    authMiddleware,
    requireScopedCompanyPermission("reports.read"),
    asyncHandler(async (req: Request, res: Response) => {
      const before =
        typeof req.query.before === "string" && !Number.isNaN(Date.parse(req.query.before))
          ? new Date(req.query.before)
          : null;
      const limit = Number(req.query.limit) || 50;
      res.json({ items: await listArchive(req.params.companyId, { limit, before }) });
    })
  );

  app.get(
    "/api/companies/:companyId/einvoicing/archive/:archiveId",
    authMiddleware,
    requireScopedCompanyPermission("reports.read"),
    asyncHandler(async (req: Request, res: Response) => {
      const row = await getArchiveEntry(req.params.companyId, req.params.archiveId);
      if (!row) throw new DomainError("NOT_FOUND", 404, undefined, "Archive entry not found");
      res.set("Content-Type", "application/xml");
      res.set("X-Content-SHA256", row.sha256);
      res.set(
        "Content-Disposition",
        `attachment; filename="einvoice-${row.kind}-${row.documentNumber.replace(/[^\w.-]+/g, "_")}.xml"`
      );
      res.send(row.xml);
    })
  );

  app.get(
    "/api/companies/:companyId/einvoicing/inbound",
    authMiddleware,
    requireScopedCompanyPermission("reports.read"),
    asyncHandler(async (req: Request, res: Response) => {
      if (req.query.review === "vendor-credits") {
        const page = z
          .object({
            limit: z.coerce.number().int().min(1).max(100).default(100),
            cursor: zUuid.optional(),
          })
          .safeParse(req.query);
        if (!page.success) throw new DomainError("VALIDATION_ERROR", 400);
        return res.json(
          await listInboundVendorCredits(req.params.companyId, page.data.limit, page.data.cursor)
        );
      }
      res.json({ items: await listInboundDocuments(req.params.companyId) });
    })
  );

  // Pull supplier documents from the ASP inbox (for ASPs without webhooks).
  app.post(
    "/api/companies/:companyId/einvoicing/inbound/poll",
    authMiddleware,
    requireScopedCompanyPermission("documents.write"),
    asyncHandler(async (req: Request, res: Response) => {
      const company = await storage.getCompany(req.params.companyId);
      if (!company) throw new DomainError("COMPANY_NOT_FOUND", 404);
      const provider = await activeProvider(company.id);
      if (!provider.capabilities.receive) {
        throw new DomainError("EINVOICE_CAPABILITY_UNSUPPORTED", 501);
      }
      if (provider.listInbound && provider.inboundOwner) {
        const poll = await runProviderPoll(provider.name, { provider, companyId: company.id });
        const run = await runProviderEvents({ provider, companyId: company.id, limit: 50 });
        return res.json({ received: poll.enqueued, results: [], processed: run.processed });
      }
      const entity = currentOnboardingEntity(
        company,
        await getLegalEntity(company.id, provider.name, provider.environment),
        provider.name,
        provider.environment
      );
      if (entity?.status !== "active") {
        throw new DomainError("EINVOICE_LEGAL_ENTITY_NOT_ACTIVE", 409);
      }
      const items = await provider.receive(null);
      const results = [];
      for (const item of items) {
        try {
          const r = await processInboundEInvoice({
            company,
            xml: item.xml,
            provider: provider.name,
            providerMessageId: item.providerMessageId,
            onboardedEntity: entity,
          });
          results.push({ providerMessageId: item.providerMessageId, status: r.status, ...r.body });
        } catch (err) {
          const e = err as DomainError;
          results.push({
            providerMessageId: item.providerMessageId,
            status: e.statusCode ?? 500,
            code: e.code,
          });
        }
      }
      res.json({ received: items.length, results });
    })
  );

  app.put(
    "/api/invoices/:id/einvoice/buyer",
    authMiddleware,
    requireCustomer,
    requireInvoiceEInvoiceAccess("documents.write"),
    strictBody(cashSaleEInvoiceBuyerSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice: owned, company } = await loadInvoiceAndCompany(req);
      await assertScopedCompanyPermission(req.user, company.id, "documents.write");
      const body = validated<CashSaleEInvoiceBuyer>(req);
      const contactId = body.contactId ?? null;
      await db.transaction(async (tx) => {
        const invoice = await lockEInvoiceInvoice(company.id, owned.id, tx);
        if (!invoice) throw genericNotFound();
        const doc = await getEInvoiceDocument(company.id, invoice.id, tx);
        if (!canRemediateCashSaleBuyer(invoice, doc)) {
          throw new DomainError("EINVOICE_BUYER_CHANGE_UNAVAILABLE", 409);
        }
        if (contactId && !(await scopedGet(customerContacts, company.id, contactId, tx))) {
          throw new DomainError("NOT_FOUND", 404, undefined, "Customer contact not found");
        }
        const before = {
          buyerType: invoice.buyerType,
          einvoiceBuyerContactId: invoice.einvoiceBuyerContactId,
        };
        const after = { buyerType: body.buyerType, einvoiceBuyerContactId: contactId };
        if (before.buyerType === after.buyerType && before.einvoiceBuyerContactId === contactId)
          return;
        await tx
          .update(invoices)
          .set({
            ...after,
            einvoiceXml: null,
            einvoiceHash: null,
            einvoiceStatus: "not_generated",
          })
          .where(and(eq(invoices.companyId, company.id), eq(invoices.id, invoice.id)));
        if (doc) {
          await upsertEInvoiceDocument(
            company.id,
            invoice.id,
            {
              xmlHash: null,
              validation: null,
              validatedAt: null,
              deliveryStatus: null,
              reportingStatus: null,
              reportBy: null,
            },
            tx
          );
        }
        await recordAudit({
          companyId: company.id,
          userId: userOf(req),
          action: "einvoice.cash_sale_buyer_updated",
          entityType: "invoice",
          entityId: invoice.id,
          before,
          after,
          req,
          required: true,
          tx,
        });
      });
      res.json({ buyerType: body.buyerType, contactId });
    })
  );

  app.put(
    "/api/invoices/:id/einvoice/transaction",
    authMiddleware,
    requireCustomer,
    requireInvoiceEInvoiceAccess("documents.write"),
    strictBody(eInvoiceTransactionSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { invoice: owned, company } = await loadInvoiceAndCompany(req);
      await assertScopedCompanyPermission(req.user, company.id, "documents.write");
      const after = normalizeEInvoiceTransaction(validated<EInvoiceTransactionBody>(req));
      await db.transaction(async (tx) => {
        const invoice = await lockEInvoiceInvoice(company.id, owned.id, tx);
        if (!invoice) throw genericNotFound();
        const doc = await getEInvoiceDocument(company.id, invoice.id, tx);
        if (!canEditEInvoiceTransaction(invoice, doc)) {
          throw new DomainError("EINVOICE_TRANSACTION_CHANGE_UNAVAILABLE", 409);
        }
        const before = parseEInvoiceTransaction(invoice.einvoiceTransaction);
        if (JSON.stringify(before) === JSON.stringify(after)) return;
        await tx
          .update(invoices)
          .set({
            einvoiceTransaction: after,
            einvoiceXml: null,
            einvoiceHash: null,
            einvoiceStatus: "not_generated",
          })
          .where(and(eq(invoices.companyId, company.id), eq(invoices.id, invoice.id)));
        if (doc) {
          await upsertEInvoiceDocument(
            company.id,
            invoice.id,
            {
              xmlHash: null,
              validation: null,
              validatedAt: null,
              deliveryStatus: null,
              reportingStatus: null,
              reportBy: null,
            },
            tx
          );
        }
        await recordAudit({
          companyId: company.id,
          userId: userOf(req),
          action: "einvoice.transaction_updated",
          entityType: "invoice",
          entityId: invoice.id,
          before,
          after,
          req,
          required: true,
          tx,
        });
      });
      res.json({ transaction: after });
    })
  );

  app.put(
    "/api/companies/:companyId/einvoicing/buyer-endpoints/:contactId",
    authMiddleware,
    requireScopedCompanyPermission("documents.write"),
    strictBody(buyerEndpointBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, contactId } = req.params;
      if (!zUuid.safeParse(contactId).success) throw new DomainError("NOT_FOUND", 404);
      const contact = await storage.getCustomerContact(contactId);
      if (!contact || contact.companyId !== companyId) {
        throw new DomainError("NOT_FOUND", 404, undefined, "Customer contact not found");
      }
      const body = validated<BuyerEndpointBody>(req);
      const scheme = body.scheme ?? PEPPOL_SCHEME_UAE_TIN;
      const participantId = normalizePeppolParticipantId(body.participantId, scheme);
      const storedTrn = contact.trnNumber ? toAsciiDigits(contact.trnNumber.trim()) : undefined;
      const endpointIssue = participantId
        ? uaePeppolEndpointIssue(scheme, participantId, tinFromTrn(storedTrn))
        : null;
      if (endpointIssue === "invalid") {
        throw new DomainError("VALIDATION_ERROR", 400, {
          fields: { participantId: ["Under scheme 0235 the participant id is the 10-digit TIN"] },
        });
      }
      if (endpointIssue === "mismatch") {
        throw new DomainError("EINVOICE_BUYER_ENDPOINT_MISMATCH", 422);
      }
      const row = await upsertBuyerEndpoint(companyId, contactId, {
        participantId: participantId ?? null,
        scheme: body.scheme ?? null,
        legalId: body.legalId ?? null,
        legalIdType: body.legalIdType ?? null,
        legalAuthority: body.legalAuthority ?? null,
      });
      res.json(row);
    })
  );

  // ─── Inbound webhook (ASP → us), HMAC-signed, raw XML body ───────────

  app.post(
    "/api/webhooks/einvoice/:companyId/inbound",
    express.raw({
      type: ["application/xml", "text/xml", "application/octet-stream"],
      limit: MAX_UPLOAD_BYTES,
    }),
    asyncHandler(async (req: Request, res: Response) => {
      const secret = inboundWebhookSecret();
      if (!secret) {
        return res.status(503).json({
          code: "EINVOICE_INBOUND_DISABLED",
          message: "Inbound e-invoicing is disabled: EINVOICE_INBOUND_WEBHOOK_SECRET is not set.",
        });
      }
      const { companyId } = req.params;
      const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const ok = verifyInboundSignature(
        raw,
        req.get(INBOUND_SIGNATURE_HEADER) ?? undefined,
        req.get(INBOUND_TIMESTAMP_HEADER) ?? undefined,
        companyId,
        secret
      );
      if (!ok) {
        return res
          .status(401)
          .json({ code: "EINVOICE_INBOUND_BAD_SIGNATURE", message: "Invalid signature" });
      }
      if (raw.length === 0) {
        return res.status(415).json({
          code: "EINVOICE_INBOUND_UNSUPPORTED_MEDIA",
          message: "Send the UBL document as application/xml",
        });
      }
      const company = zUuid.safeParse(companyId).success
        ? await storage.getCompany(companyId)
        : undefined;
      if (!company) return res.status(404).json({ code: "NOT_FOUND", message: "Unknown company" });
      const result = await processInboundEInvoice({
        company: company as Company & { peppolParticipantId?: string | null },
        xml: raw.toString("utf8"),
        providerMessageId: req.get("x-einvoice-message-id") ?? null,
      });
      res.status(result.status).json(result.body);
    })
  );
}
