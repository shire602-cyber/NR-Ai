/**
 * Customer portal (W4-D: R16-04, R16-05, R16-06, R16-07, R16-16, R16-19).
 *
 * Staff (authenticated, company access):
 *   POST   /api/portal/generate-access          { contactId, ttlDays? } → link shown once (90 days)
 *   POST   /api/portal/revoke-access            { contactId }
 *   GET    /api/portal/contacts/:contactId/access          link metadata + access log
 *
 * Customer (portal link or OTP session token; throttled and logged):
 *   POST /api/portal/login/request  { companyId, email }        one-time code by email
 *   POST /api/portal/login/verify   { companyId, email, code }  → session token (12 h)
 *   GET  /api/portal/:token/info | invoices | invoices/:id/pdf | invoices/:id/einvoice
 *   POST /api/portal/:token/invoices/:id/pay                   → hosted checkout URL
 *   GET  /api/portal/:token/statement[?from&asOf&format=pdf]
 *   GET  /api/portal/:token/quotes ; POST /api/portal/:token/quotes/:id/respond
 *   GET  /api/portal/:token/documents ; POST /api/portal/:token/documents (upload)
 *
 * Identity is the contact id carried by the token. Only issued documents (sent, posted,
 * partial, paid) are ever listed or downloadable; drafts, void and cancelled are 404.
 */
import { membershipInForceRaw } from "../services/firm/link-window";
import type { Express, Request, RequestHandler, Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { storage } from "../storage";
import { db, pool } from "../db";
import { authMiddleware } from "../middleware/auth";
import { assertTrialAccess } from "../middleware/trialAccessPolicy";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { DomainError } from "../errors";
import { resolve } from "../platform/service-registry";
import { registerQuoteServices, type QuotesRespond } from "../services/quote-state.service";
import { generateInvoicePDF } from "../services/pdf-invoice.service";
import { invoices, quotes, type CustomerContact } from "../../shared/schema";
import {
  generatePortalAccessBody,
  portalLoginRequestBody,
  portalLoginVerifyBody,
  portalQuoteResponseBody,
  revokePortalAccessBody,
  statementQuery,
  type GeneratePortalAccessBody,
  type PortalQuoteResponseBody,
} from "../../shared/validators/portal";
import {
  allowCodeRequest,
  checkPortalThrottle,
  clientIp,
  createLoginCode,
  hashPortalToken,
  issuePortalLink,
  listPortalAccessLog,
  listPortalLinks,
  logPortalAccess,
  recordPortalFailure,
  resolvePortalToken,
  revokePortalLinks,
  verifyLoginCode,
} from "../services/portal-access.service";
import { isKnownInviteToken } from "../services/portal-invitations.service";
import { buildCustomerStatement, renderStatementPdf } from "../services/customer-statement.service";
import {
  contentDisposition,
  createVaultDocument,
  listVaultDocuments,
  readValidatedUpload,
} from "../services/document-vault.service";
import { checkoutForInvoice, paymentsAvailability, publicBaseUrl } from "../services/payments";
import { buildPortalCodeEmail, sendEmail } from "../services/email.service";
import { resolveEmailLanguage } from "../services/email-layout";
import { localDateSql, receivableSettledSql } from "../reporting/settlement";
import { actorFromRequest, assertCompanyPermission } from "../services/approval-rules.service";
import type { Permission } from "../../shared/permissions";
import {
  customerEInvoiceOutcome,
  getCustomerEInvoiceOutcome,
  type EInvoiceCustomerEvidence,
} from "../services/einvoice/customer-outcome";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ISSUED_STATUSES = ["sent", "posted", "partial", "paid"] as const;

/**
 * Throttle a public portal/share request per IP and per token (R16-07). Answers 429 with
 * Retry-After when the caller is over the limit.
 */
export function portalGuard(scope: string): RequestHandler {
  return asyncHandler(async (req, res, next) => {
    const ip = clientIp(req);
    const bodyToken = (req.body as { token?: unknown } | undefined)?.token;
    const raw =
      req.params.token ??
      req.params.shareToken ??
      (scope === "invite" && typeof bodyToken === "string" ? bodyToken : null) ??
      null;
    const reason = await checkPortalThrottle(
      ip,
      raw ? `${scope}:${hashPortalToken(raw)}` : null,
      scope === "invite" && typeof raw === "string" ? () => isKnownInviteToken(raw) : undefined
    );
    if (reason) {
      void logPortalAccess({ req, outcome: "throttled" });
      res.setHeader("Retry-After", "600");
      res.status(429).json({
        code: "PORTAL_RATE_LIMITED",
        message: "Too many requests. Please wait a few minutes and try again.",
      });
      return;
    }
    next();
  });
}

/** Count a bad credential against the caller's IP (used by share-link routes too). */
export async function notePortalFailure(req: Request, outcome = "invalid"): Promise<void> {
  await recordPortalFailure(clientIp(req));
  if (req.path.startsWith("/api/public/")) void logPortalAccess({ req, outcome });
}

interface PortalCtx {
  contact: CustomerContact;
  tokenId: string;
  companyId: string;
}

/** Resolve the token or answer 404 / 410; every outcome is logged. */
async function portalContact(req: Request, res: Response): Promise<PortalCtx | null> {
  const r = await resolvePortalToken(req.params.token);
  if (r.status !== "ok") {
    await notePortalFailure(req);
    await logPortalAccess({
      req,
      outcome: r.status,
      companyId: r.token?.companyId,
      contactId: r.token?.contactId,
      tokenId: r.token?.id,
    });
    if (r.status === "invalid") {
      res
        .status(404)
        .json({ code: "PORTAL_LINK_INVALID", message: "Invalid or expired portal link" });
    } else {
      res.status(410).json({
        code: r.status === "expired" ? "PORTAL_LINK_EXPIRED" : "PORTAL_LINK_REVOKED",
        message:
          r.status === "expired" ? "This portal link has expired" : "This portal link was revoked",
      });
    }
    return null;
  }
  await logPortalAccess({
    req,
    outcome: "ok",
    companyId: r.token.companyId,
    contactId: r.contact.id,
    tokenId: r.token.id,
  });
  return { contact: r.contact, tokenId: r.token.id, companyId: r.token.companyId };
}

async function staffContact(
  req: Request,
  contactId: string,
  permission: Permission = "reports.read"
): Promise<CustomerContact> {
  const userId = (req.user as { id: string }).id;
  const contact = UUID_RE.test(contactId) ? await storage.getCustomerContact(contactId) : undefined;
  // Another tenant's contact is answered like a missing one (no existence oracle).
  if (!contact || !(await storage.hasCompanyAccess(userId, contact.companyId))) {
    throw new DomainError("CONTACT_NOT_FOUND", 404, undefined, "Contact not found");
  }
  // /portal is outside the central company-role policy, so the staff routes check the role here:
  // a viewer may read link metadata but not mint or revoke links (J4).
  await assertCompanyPermission(actorFromRequest(req), contact.companyId, [permission]);
  await assertTrialAccess(contact.companyId, req.user!);
  return contact;
}

export interface PortalInvoiceRow {
  id: string;
  number: string;
  invoiceType: string;
  date: string;
  dueDate: string | null;
  currency: string;
  subtotal: number;
  vatAmount: number;
  total: number;
  amountPaid: number;
  amountDue: number;
  status: string;
  paymentStatus: "paid" | "partially_paid" | "overdue" | "unpaid" | "credit";
  einvoice:
    | (NonNullable<ReturnType<typeof customerEInvoiceOutcome>> & {
        uuid: string | null;
        hasXml: boolean;
      })
    | null;
}

/** Issued documents of one contact with their open balance (R16-04/R16-06). */
export async function contactInvoices(
  companyId: string,
  contactId: string,
  invoiceId?: string
): Promise<PortalInvoiceRow[]> {
  const params: unknown[] = [companyId, contactId];
  let extra = "";
  if (invoiceId) {
    params.push(invoiceId);
    extra = "AND i.id = $3";
  }
  const { rows } = await pool.query(
    `SELECT i.id, i.number, i.invoice_type, i.date, i.due_date, i.currency, i.subtotal, i.vat_amount,
            i.total, i.status, i.einvoice_status, i.einvoice_uuid, (i.einvoice_xml IS NOT NULL) AS has_xml,
            i.einvoice_provider, i.einvoice_provider_message_id,
            CASE WHEN d.id IS NOT NULL THEN jsonb_build_object(
              'status', d.status, 'provider', d.provider, 'providerMessageId', d.provider_message_id,
              'providerStatus', d.provider_status, 'deliveryStatus', d.delivery_status,
              'reportingStatus', d.reporting_status, 'validation', d.validation
            ) END AS einvoice_evidence,
            ${receivableSettledSql("i")}::text AS settled,
            (i.due_date IS NOT NULL
              AND ${localDateSql("i.due_date")} < ${localDateSql("now()")}) AS past_due
       FROM invoices i
       LEFT JOIN einvoice_documents d ON d.company_id = i.company_id AND d.invoice_id = i.id
      WHERE i.company_id = $1 AND i.contact_id = $2
        AND i.status IN ('sent', 'posted', 'partial', 'paid') ${extra}
      ORDER BY i.date DESC, i.number DESC`,
    params
  );
  return rows.map((r: Record<string, unknown>) => {
    const total = Number(r.total);
    const isCredit = r.invoice_type === "credit_note";
    const settled = isCredit ? 0 : Number(r.settled);
    const due = isCredit ? 0 : Math.max(0, Math.round((total - settled) * 100) / 100);
    const dueDate = r.due_date ? new Date(r.due_date as string) : null;
    const eInvoiceOutcome = customerEInvoiceOutcome(
      {
        einvoiceStatus: r.einvoice_status as string | null,
        einvoiceProvider: r.einvoice_provider as string | null,
        einvoiceProviderMessageId: r.einvoice_provider_message_id as string | null,
      },
      r.einvoice_evidence as EInvoiceCustomerEvidence | null
    );
    return {
      id: r.id as string,
      number: r.number as string,
      invoiceType: r.invoice_type as string,
      date: new Date(r.date as string).toISOString(),
      dueDate: dueDate ? dueDate.toISOString() : null,
      currency: (r.currency as string) ?? "AED",
      subtotal: Number(r.subtotal),
      vatAmount: Number(r.vat_amount),
      total,
      amountPaid: Math.min(total, settled),
      amountDue: due,
      status: r.status as string,
      paymentStatus: isCredit
        ? "credit"
        : r.status === "paid" || due === 0
          ? "paid"
          : // Overdue is a calendar-date rule (Asia/Dubai): due before today, with anything still
            // open, whether or not part of it was paid. Due today is not overdue.
            r.past_due === true
            ? "overdue"
            : settled > 0
              ? "partially_paid"
              : "unpaid",
      einvoice: eInvoiceOutcome
        ? {
            ...eInvoiceOutcome,
            uuid: (r.einvoice_uuid as string | null) ?? null,
            hasXml: r.has_xml === true,
          }
        : null,
    };
  });
}

export function registerPortalPublicRoutes(app: Express) {
  registerQuoteServices();
  // ─── Staff: portal links ──────────────────────────────────────────────────
  app.post(
    "/api/portal/generate-access",
    authMiddleware,
    strictBody(generatePortalAccessBody),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<GeneratePortalAccessBody>(req);
      const contact = await staffContact(req, body.contactId, "documents.write");
      const { token, expiresAt } = await issuePortalLink({
        companyId: contact.companyId,
        contactId: contact.id,
        createdBy: (req.user as { id: string }).id,
        ttlDays: body.ttlDays,
      });
      // The token is shown once; only its hash is stored.
      res.json({
        portalUrl: `/portal/${token}`,
        token,
        expiresAt: expiresAt.toISOString(),
        shownOnce: true,
      });
    })
  );

  app.post(
    "/api/portal/revoke-access",
    authMiddleware,
    strictBody(revokePortalAccessBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { contactId } = parsedBody<{ contactId: string }>(req);
      const contact = await staffContact(req, contactId, "documents.write");
      const revoked = await revokePortalLinks(contact.companyId, contact.id);
      res.json({ revoked });
    })
  );

  app.get(
    "/api/portal/contacts/:contactId/access",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const contact = await staffContact(req, req.params.contactId);
      res.json({
        links: await listPortalLinks(contact.companyId, contact.id),
        accessLog: await listPortalAccessLog(contact.companyId, contact.id),
      });
    })
  );

  // ─── Customer: one-time-code sign-in ──────────────────────────────────────
  app.post(
    "/api/portal/login/request",
    portalGuard("login"),
    // companyId here only names which supplier's portal the customer signs in to.
    strictBody(portalLoginRequestBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, email } = parsedBody<{ companyId: string; email: string }>(req);
      const generic = {
        message:
          "If this email belongs to a customer of this company, a sign-in code is on its way.",
      };
      if (!(await allowCodeRequest(email))) return res.json(generic);
      const created = await createLoginCode(companyId, email);
      await logPortalAccess({
        req,
        outcome: created ? "code_sent" : "code_no_match",
        companyId: created ? companyId : null,
        contactId: created?.contact.id ?? null,
      });
      if (created) {
        const company = await storage.getCompany(companyId);
        const built = buildPortalCodeEmail({
          companyName: company?.name ?? "Muhasib.ai",
          code: created.code,
          language: resolveEmailLanguage(null, created.contact.preferredLanguage),
        });
        await sendEmail(email, built.subject, built.text, {
          html: built.html,
          fromName: company?.name,
          companyId,
          category: "portal_login",
          sensitive: true,
        });
      }
      res.json(generic);
    })
  );

  app.post(
    "/api/portal/login/verify",
    portalGuard("login"),
    strictBody(portalLoginVerifyBody, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, email, code } = parsedBody<{
        companyId: string;
        email: string;
        code: string;
      }>(req);
      const session = await verifyLoginCode(companyId, email, code);
      if (!session) {
        await notePortalFailure(req);
        await logPortalAccess({ req, outcome: "code_invalid" });
        throw new DomainError(
          "PORTAL_CODE_INVALID",
          401,
          undefined,
          "The code is invalid or expired"
        );
      }
      await logPortalAccess({
        req,
        outcome: "session_issued",
        companyId,
        contactId: session.contactId,
      });
      res.json({ token: session.token, expiresAt: session.expiresAt.toISOString() });
    })
  );

  // ─── Customer: token routes ───────────────────────────────────────────────
  async function portalInfoOf(ctx: PortalCtx) {
    const company = await storage.getCompany(ctx.companyId);
    const payments = paymentsAvailability();
    return {
      customerName: ctx.contact.name,
      customerNameAr: ctx.contact.nameAr ?? null,
      contactPerson: ctx.contact.contactPerson || null,
      companyId: ctx.companyId,
      companyName: company?.name || "Muhasib.ai",
      companyLogo: company?.logoUrl || null,
      preferredLanguage: ctx.contact.preferredLanguage ?? null,
      companyLocale: company?.locale === "ar" ? "ar" : "en",
      onlinePayment: { available: payments.available, status: payments.status },
    };
  }

  async function portalInvoicesOf(ctx: PortalCtx) {
    const payments = paymentsAvailability();
    const rows = await contactInvoices(ctx.companyId, ctx.contact.id);
    return rows.map((r) => ({
      ...r,
      canPayOnline: payments.available && r.invoiceType !== "credit_note" && r.amountDue > 0,
    }));
  }

  app.get(
    "/api/portal/:token/info",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      res.json(await portalInfoOf(ctx));
    })
  );

  // The first screen in one round trip: who and which company (info) and the invoice list.
  // Statement, quotes and documents are fetched when their tab opens.
  app.get(
    "/api/portal/:token/overview",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      res.setHeader("Cache-Control", "private, no-store");
      const [info, invoices] = await Promise.all([portalInfoOf(ctx), portalInvoicesOf(ctx)]);
      res.json({ info, invoices });
    })
  );

  app.get(
    "/api/portal/:token/invoices",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      res.json(await portalInvoicesOf(ctx));
    })
  );

  async function ownIssuedInvoice(ctx: PortalCtx, invoiceId: string) {
    if (!UUID_RE.test(invoiceId)) return null;
    const [row] = await db
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.id, invoiceId),
          eq(invoices.companyId, ctx.companyId),
          eq(invoices.contactId, ctx.contact.id),
          inArray(invoices.status, [...ISSUED_STATUSES])
        )
      );
    return row ?? null;
  }

  app.get(
    "/api/portal/:token/invoices/:invoiceId/pdf",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      const invoice = await ownIssuedInvoice(ctx, req.params.invoiceId);
      if (!invoice) {
        return res.status(404).json({ code: "INVOICE_NOT_FOUND", message: "Invoice not found" });
      }
      const lines = await storage.getInvoiceLinesByInvoiceId(invoice.id);
      const company = await storage.getCompany(invoice.companyId);
      if (!company)
        return res.status(404).json({ message: "Company not found", code: "COMPANY_NOT_FOUND" });
      const { invoicePdfOptions } = await import("./invoices.routes");
      const pdfBuffer = await generateInvoicePDF(
        invoice,
        lines,
        company,
        await invoicePdfOptions(invoice)
      );
      res.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="invoice-${invoice.number}.pdf"`,
        "Content-Length": pdfBuffer.length.toString(),
      });
      res.send(pdfBuffer);
    })
  );

  // R16-19: the e-invoice document (UBL XML) and its status when one was generated.
  app.get(
    "/api/portal/:token/invoices/:invoiceId/einvoice",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      const invoice = await ownIssuedInvoice(ctx, req.params.invoiceId);
      if (!invoice || !invoice.einvoiceXml) {
        return res
          .status(404)
          .json({ code: "EINVOICE_NOT_FOUND", message: "No e-invoice for this invoice" });
      }
      const outcome = await getCustomerEInvoiceOutcome(invoice);
      res.set({
        "Content-Type": "application/xml; charset=utf-8",
        "Content-Disposition": `attachment; filename="einvoice-${invoice.number}.xml"`,
        "X-Einvoice-Status": outcome?.status ?? "generated",
        "X-Einvoice-Environment": outcome?.environment ?? "unknown",
      });
      res.send(invoice.einvoiceXml);
    })
  );

  app.post(
    "/api/portal/:token/invoices/:invoiceId/pay",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      const invoice = await ownIssuedInvoice(ctx, req.params.invoiceId);
      if (!invoice) throw new DomainError("INVOICE_NOT_FOUND", 404, undefined, "Invoice not found");
      if (!paymentsAvailability().available) {
        throw new DomainError(
          "PAYMENTS_REQUIRES_EXTERNAL",
          503,
          undefined,
          "Online payment is not available"
        );
      }
      const back = `${publicBaseUrl()}/portal/${req.params.token}`;
      res.json(
        await checkoutForInvoice({
          companyId: ctx.companyId,
          invoiceId: invoice.id,
          successUrl: `${back}?payment=success`,
          cancelUrl: `${back}?payment=cancelled`,
        })
      );
    })
  );

  app.get(
    "/api/portal/:token/statement",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      const q = statementQuery.parse(req.query);
      const st = await buildCustomerStatement({
        companyId: ctx.companyId,
        contactId: ctx.contact.id,
        from: q.from,
        asOf: q.asOf,
      });
      if (q.format === "pdf") {
        const pdf = await renderStatementPdf(st);
        res.set({
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="statement-${st.asOf}.pdf"`,
        });
        return res.send(pdf);
      }
      res.json(st);
    })
  );

  app.get(
    "/api/portal/:token/quotes",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      const rows = await db
        .select({
          id: quotes.id,
          number: quotes.number,
          date: quotes.date,
          expiryDate: quotes.expiryDate,
          currency: quotes.currency,
          subtotal: quotes.subtotal,
          vatAmount: quotes.vatAmount,
          total: quotes.total,
          status: quotes.status,
        })
        .from(quotes)
        .where(
          and(
            eq(quotes.companyId, ctx.companyId),
            eq(quotes.contactId, ctx.contact.id),
            inArray(quotes.status, ["sent", "accepted", "declined", "converted"])
          )
        );
      res.json(rows);
    })
  );

  app.post(
    "/api/portal/:token/quotes/:quoteId/respond",
    portalGuard("portal"),
    strictBody(portalQuoteResponseBody),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      const body = parsedBody<PortalQuoteResponseBody>(req);
      if (!UUID_RE.test(req.params.quoteId)) throw new DomainError("QUOTE_NOT_FOUND", 404);
      // S1: the quote state machine owns the status change (quotes.respond): only a sent,
      // unexpired quote of THIS contact can be answered, once, with the signed response row.
      const respond = resolve<QuotesRespond>("quotes.respond");
      const out = await respond({
        companyId: ctx.companyId,
        quoteId: req.params.quoteId,
        contactId: ctx.contact.id,
        decision: body.decision,
        signerName: body.signerName,
        comment: body.comment ?? null,
        ip: clientIp(req),
      });
      res.json({ id: out.id, number: out.number, status: out.status });
    })
  );

  app.get(
    "/api/portal/:token/documents",
    portalGuard("portal"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      const docs = await listVaultDocuments(ctx.companyId, { contactId: ctx.contact.id });
      res.json(
        docs.map((d) => ({
          id: d.id,
          name: d.name,
          category: d.category,
          fileName: d.fileName,
          fileSize: d.fileSize,
          mimeType: d.mimeType,
          source: d.source,
          createdAt: d.createdAt,
        }))
      );
    })
  );

  // R16-16: the customer uploads a file into the company's vault (bound to their contact).
  app.post(
    "/api/portal/:token/documents",
    portalGuard("portal_upload"),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await portalContact(req, res);
      if (!ctx) return;
      const { meta, file } = await readValidatedUpload(req);
      const actor = await pool.query(
        `SELECT user_id FROM company_users cu WHERE company_id = $1 AND ${membershipInForceRaw("cu")}
          ORDER BY (role = 'owner') DESC, created_at ASC LIMIT 1`,
        [ctx.companyId]
      );
      if (!actor.rows[0]) throw new DomainError("NO_COMPANY_USER", 409);
      const doc = await createVaultDocument({
        companyId: ctx.companyId,
        uploadedBy: actor.rows[0].user_id,
        file,
        name: meta.name ?? `${ctx.contact.name} — ${file.fileName}`,
        category: meta.category ?? "other",
        description:
          meta.description ?? `Uploaded by ${ctx.contact.name} through the customer portal`,
        contactId: ctx.contact.id,
        source: "customer_portal",
        note: meta.note ?? null,
      });
      res.status(201).json({
        id: doc.id,
        name: doc.name,
        fileName: doc.fileName,
        fileSize: doc.fileSize,
        mimeType: doc.mimeType,
        contentDisposition: contentDisposition(doc.fileName),
      });
    })
  );
}
