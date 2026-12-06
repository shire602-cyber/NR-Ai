/**
 * Authenticated customer portal (W4-D: R16-05, R16-15, R16-16; STEP5 invitations).
 *
 * A portal login acts for exactly one customer contact per supplier (customer_portal_accounts,
 * created when the customer accepts an invitation). Access comes ONLY from that binding: a portal
 * user is never a company_users member, so nothing here (or anywhere) reads company data on their
 * behalf. Everything is scoped by (company, contact): its issued invoices, its statement of
 * account, documents it shared or that were shared with it, and its customer-visible message
 * thread. Internal staff threads and other customers' data are never returned; another contact's
 * invoice is a 404. A login with no (or a removed) binding gets 403.
 */
import type { Express, Request, Response, NextFunction, RequestHandler } from "express";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { storage } from "../storage";
import { db } from "../db";
import { authMiddleware } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { DomainError } from "../errors";
import { generateInvoicePDF } from "../services/pdf-invoice.service";
import {
  companies,
  customerPortalAccounts,
  invoices,
  messages,
  type Company,
  type CustomerContact,
} from "../../shared/schema";
import {
  portalAccountForUser,
  portalAccountsForUser,
  touchPortalAccount,
} from "../services/portal-access.service";
import { buildCustomerStatement, renderStatementPdf } from "../services/customer-statement.service";
import {
  createVaultDocument,
  listVaultDocuments,
  readValidatedUpload,
} from "../services/document-vault.service";
import {
  portalMessageBody,
  portalProfileBody,
  statementQuery,
  type PortalMessageBody,
  type PortalProfileBody,
} from "../../shared/validators/portal";
import { contactInvoices, ISSUED_STATUSES } from "./portal.public.routes";
import { getCustomerEInvoiceOutcome } from "../services/einvoice/customer-outcome";
import { checkoutForInvoice, paymentsAvailability, publicBaseUrl } from "../services/payments";
import { fromFils, sumFils, toFils } from "../../shared/money";

interface PortalScope {
  companyId: string;
  company: Company;
  contact: CustomerContact;
  userId: string;
  accountId: string;
}

const scopeOf = (req: Request): PortalScope => (req as Request & { portal: PortalScope }).portal;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A signed-in user with an active binding to an active contact. The binding is the only source of
 * access: the user's type and any company membership are irrelevant here. `X-Portal-Account`
 * picks one of the user's OWN bindings. An unavailable selection fails without switching scope.
 */
async function requirePortalUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set("Cache-Control", "no-store");
  const user = req.user as { id: string } | undefined;
  if (!user) {
    res.status(401).json({ message: "Authentication required", code: "AUTH_REQUIRED" });
    return;
  }
  const header = req.headers["x-portal-account"];
  const preferred = typeof header === "string" && UUID_RE.test(header) ? header : null;
  const binding =
    header === undefined || preferred ? await portalAccountForUser(user.id, preferred) : null;
  if (!binding) {
    // The supplier whose access went away: the selected binding for a stale header, otherwise
    // the newest one. Only the user's OWN bindings are named, so nothing leaks across tenants.
    const own = await db
      .select({ id: customerPortalAccounts.id, supplierName: companies.name })
      .from(customerPortalAccounts)
      .leftJoin(companies, eq(companies.id, customerPortalAccounts.companyId))
      .where(eq(customerPortalAccounts.userId, user.id))
      .orderBy(desc(customerPortalAccounts.createdAt));
    // A stale or forged header names nothing it does not own: only an exact own binding is named.
    const named = preferred ? own.find((row) => row.id === preferred) : own[0];
    const removed = own.length > 0 ? { supplierName: named?.supplierName ?? null } : null;
    res.status(403).json(
      removed
        ? {
            code: "PORTAL_ACCESS_REVOKED",
            message: "Your access to this customer portal was removed.",
            supplierName: removed.supplierName ?? null,
          }
        : {
            code: "PORTAL_CONTACT_NOT_LINKED",
            message:
              "This account is not linked to a customer portal. Ask your supplier to invite you.",
          }
    );
    return;
  }
  const [company, contact] = await Promise.all([
    storage.getCompany(binding.companyId),
    storage.getCustomerContact(binding.contactId),
  ]);
  if (!company || !contact || contact.companyId !== company.id || !contact.isActive) {
    res.status(403).json({
      code: "PORTAL_ACCESS_REVOKED",
      message: "Your access to this customer portal was removed.",
      supplierName: company?.name ?? null,
    });
    return;
  }
  void touchPortalAccount(binding.id);
  (req as Request & { portal: PortalScope }).portal = {
    companyId: company.id,
    company,
    contact,
    userId: user.id,
    accountId: binding.id,
  };
  next();
}

/** One issued invoice of the signed-in customer's own contact, or null (a 404 for all others). */
async function ownInvoice(scope: PortalScope, id: string) {
  if (!UUID_RE.test(id)) return null;
  const [row] = await db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.id, id),
        eq(invoices.companyId, scope.companyId),
        eq(invoices.contactId, scope.contact.id),
        inArray(invoices.status, [...ISSUED_STATUSES])
      )
    );
  return row ?? null;
}

interface CurrencyTotal {
  currency: string;
  fils: number;
  amount: string;
  count: number;
}

/** Sum by currency in integer fils; amounts of different currencies are never added together. */
export function totalsByCurrency(
  rows: Array<{ currency: string; amountDue: number }>
): CurrencyTotal[] {
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    const list = groups.get(r.currency) ?? [];
    list.push(toFils(r.amountDue, { rounding: "halfUp" }));
    groups.set(r.currency, list);
  }
  return [...groups.entries()]
    .map(([currency, list]) => {
      const fils = sumFils(list);
      return { currency, fils, amount: fromFils(fils), count: list.length };
    })
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

/** S5-SEC-6: what a customer sees of a message: no sender, recipient, company or contact ids. */
export function portalMessageDto(
  m: {
    id: string;
    threadId: string | null;
    subject: string | null;
    content: string;
    senderId: string;
    isRead: boolean | null;
    createdAt: Date;
  },
  viewerId: string
) {
  return {
    id: m.id,
    threadId: m.threadId,
    subject: m.subject,
    content: m.content,
    isRead: !!m.isRead,
    fromMe: m.senderId === viewerId,
    createdAt: m.createdAt,
  };
}

/**
 * T-291 (S5-SEC-6): what a customer sees of a vault document: no storage key, file url, hash,
 * staff user id, tags, reminder state, version, or company/contact ids. `received` says the file
 * has an uploader (the portal shows a tick).
 */
export function portalDocumentDto(doc: {
  id: string;
  name: string;
  nameAr: string | null;
  category: string;
  fileName: string;
  fileSize: number | null;
  mimeType: string | null;
  expiryDate: Date | null;
  source: string;
  createdAt: Date;
  uploadedBy: string | null;
}) {
  return {
    id: doc.id,
    name: doc.name,
    nameAr: doc.nameAr,
    category: doc.category,
    fileName: doc.fileName,
    fileSize: doc.fileSize,
    mimeType: doc.mimeType,
    expiryDate: doc.expiryDate,
    source: doc.source,
    createdAt: doc.createdAt,
    // Currently true for every reachable document; kept only for the existing UI tick.
    received: !!doc.uploadedBy,
  };
}

export function registerClientPortalRoutes(app: Express): void {
  const chain: RequestHandler[] = [
    authMiddleware as RequestHandler,
    (req, res, next) => {
      requirePortalUser(req, res, next).catch(next);
    },
  ];

  const pinnedWriteChain: RequestHandler[] = [
    authMiddleware as RequestHandler,
    (req, res, next) => {
      if (!req.get("X-Portal-Account")) {
        res.set("Cache-Control", "no-store");
        return next(new DomainError("PORTAL_ACCESS_REVOKED", 403));
      }
      requirePortalUser(req, res, next).catch(next);
    },
  ];

  app.get(
    "/api/client-portal/company",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const { accountId, company, contact } = scopeOf(req);
      // S5-SEC-6: the customer sees the supplier only; the supplier's accounting firm is NR firm
      // context and is never returned here.
      res.json({
        portalAccountId: accountId,
        id: company.id,
        name: company.name,
        logoUrl: company.logoUrl ?? null,
        contactEmail: company.contactEmail ?? null,
        customer: { id: contact.id, name: contact.name, nameAr: contact.nameAr ?? null },
      });
    })
  );

  // The signed-in customer's supplier portals (the switcher).
  app.get(
    "/api/client-portal/accounts",
    authMiddleware as RequestHandler,
    asyncHandler(async (req: Request, res: Response) => {
      res.set("Cache-Control", "no-store");
      const userId = (req.user as { id: string }).id;
      const bindings = await portalAccountsForUser(userId);
      const out = [];
      for (const b of bindings) {
        const [company, contact] = await Promise.all([
          storage.getCompany(b.companyId),
          storage.getCustomerContact(b.contactId),
        ]);
        if (!company || !contact || contact.companyId !== company.id || !contact.isActive) continue;
        out.push({
          id: b.id,
          company: { id: company.id, name: company.name, logoUrl: company.logoUrl ?? null },
          customer: { id: contact.id, name: contact.name, nameAr: contact.nameAr ?? null },
        });
      }
      res.json(out);
    })
  );

  // The customer edits their own display name. Only `name` is accepted; email, user type and the
  // supplier binding can never be changed here, and the row updated is the signed-in user's own.
  app.patch(
    "/api/client-portal/profile",
    ...chain,
    strictBody(portalProfileBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { userId } = scopeOf(req);
      const { name } = parsedBody<PortalProfileBody>(req);
      const user = await storage.updateUser(userId, { name });
      res.json({ id: user.id, name: user.name, email: user.email });
    })
  );

  app.get(
    "/api/client-portal/dashboard",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, contact } = scopeOf(req);
      const all = await contactInvoices(companyId, contact.id);
      const rows = all.filter((r) => r.invoiceType !== "credit_note");
      const outstanding = rows.filter((r) => r.amountDue > 0);
      const overdue = rows.filter((r) => r.paymentStatus === "overdue");
      const paid = rows.filter((r) => r.paymentStatus === "paid");
      // "Next payment due" is the earliest open invoice that is not yet overdue (due today or later);
      // an overdue invoice is reported by the overdue totals, never as an upcoming due date.
      const nextDue =
        outstanding
          .filter((r) => r.dueDate && r.paymentStatus !== "overdue")
          .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)))[0] ?? null;
      const docs = await listVaultDocuments(companyId, { contactId: contact.id });
      res.json({
        invoices: {
          total: rows.length,
          outstanding: outstanding.length,
          overdue: overdue.length,
          paid: paid.length,
        },
        // Per currency, summed in integer fils (G5): AED and USD are never added together.
        outstandingByCurrency: totalsByCurrency(outstanding),
        overdueByCurrency: totalsByCurrency(overdue),
        nextDue: nextDue
          ? {
              id: nextDue.id,
              number: nextDue.number,
              dueDate: nextDue.dueDate,
              currency: nextDue.currency,
              amountDue: nextDue.amountDue,
            }
          : null,
        documents: { total: docs.length },
        recentInvoices: all.slice(0, 5),
        onlinePayment: { available: paymentsAvailability().available },
      });
    })
  );

  app.get(
    "/api/client-portal/invoices",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, contact } = scopeOf(req);
      res.json(await contactInvoices(companyId, contact.id));
    })
  );

  app.get(
    "/api/client-portal/invoices/:id/pdf",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const scope = scopeOf(req);
      const invoice = await ownInvoice(scope, req.params.id);
      if (!invoice)
        return res.status(404).json({ message: "Invoice not found", code: "INVOICE_NOT_FOUND" });
      const lines = await storage.getInvoiceLinesByInvoiceId(invoice.id);
      // Same options as the share-link portal: amount settled (payments + credits) so the PDF
      // shows the real AMOUNT DUE, from the settlement rule (T-582).
      const { invoicePdfOptions } = await import("./invoices.routes");
      const pdfBuffer = await generateInvoicePDF(
        invoice,
        lines,
        scope.company,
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

  app.get(
    "/api/client-portal/invoices/:id/einvoice",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const invoice = await ownInvoice(scopeOf(req), req.params.id);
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

  // Pay now: the same hosted checkout as the token portal, for the customer's own open invoice.
  app.post(
    "/api/client-portal/invoices/:id/pay",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const scope = scopeOf(req);
      const invoice = await ownInvoice(scope, req.params.id);
      if (!invoice) throw new DomainError("INVOICE_NOT_FOUND", 404, undefined, "Invoice not found");
      if (!paymentsAvailability().available) {
        throw new DomainError(
          "PAYMENTS_REQUIRES_EXTERNAL",
          503,
          undefined,
          "Online payment is not available"
        );
      }
      const back = `${publicBaseUrl()}/client-portal/invoices`;
      res.json(
        await checkoutForInvoice({
          companyId: scope.companyId,
          invoiceId: invoice.id,
          successUrl: `${back}?payment=success`,
          cancelUrl: `${back}?payment=cancelled`,
        })
      );
    })
  );

  app.get(
    "/api/client-portal/documents",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, contact } = scopeOf(req);
      const docs = await listVaultDocuments(companyId, { contactId: contact.id });
      res.json(docs.map(portalDocumentDto));
    })
  );

  app.post(
    "/api/client-portal/documents",
    ...pinnedWriteChain,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, contact, userId, accountId } = scopeOf(req);
      const { meta, file } = await readValidatedUpload(req);
      if (!(await portalAccountForUser(userId, accountId))) {
        throw new DomainError("PORTAL_ACCESS_REVOKED", 403);
      }
      const doc = await createVaultDocument({
        companyId,
        uploadedBy: userId,
        file,
        name: meta.name ?? file.fileName,
        nameAr: meta.nameAr ?? null,
        category: meta.category ?? "other",
        description: meta.description ?? null,
        expiryDate: meta.expiryDate ?? null,
        contactId: contact.id,
        source: "customer_portal",
        note: meta.note ?? null,
      });
      res.status(201).json(portalDocumentDto(doc));
    })
  );

  // R16-15: the customer's statement of account (not the company's P&L / balance sheet).
  app.get(
    "/api/client-portal/statements",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, contact, accountId } = scopeOf(req);
      const q = statementQuery.parse(req.query);
      const st = await buildCustomerStatement({
        companyId,
        contactId: contact.id,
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
      res.json({ ...st, accountId });
    })
  );

  app.get(
    "/api/client-portal/messages",
    ...chain,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, contact, userId } = scopeOf(req);
      const rows = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.companyId, companyId),
            eq(messages.contactId, contact.id),
            eq(messages.visibility, "customer")
          )
        )
        .orderBy(asc(messages.createdAt));
      res.json(rows.map((m) => portalMessageDto(m, userId)));
    })
  );

  app.post(
    "/api/client-portal/messages",
    ...pinnedWriteChain,
    strictBody(portalMessageBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId, contact, userId, accountId } = scopeOf(req);
      const body = parsedBody<PortalMessageBody>(req);
      if (body.threadId) {
        const [thread] = await db
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.companyId, companyId),
              eq(messages.contactId, contact.id),
              eq(messages.visibility, "customer"),
              eq(messages.threadId, body.threadId)
            )
          )
          .limit(1);
        if (!thread) throw new DomainError("THREAD_NOT_FOUND", 404, undefined, "Thread not found");
      }
      if (!(await portalAccountForUser(userId, accountId))) {
        throw new DomainError("PORTAL_ACCESS_REVOKED", 403);
      }
      const [message] = await db
        .insert(messages)
        .values({
          companyId,
          threadId: body.threadId ?? null,
          subject: body.subject ?? null,
          content: body.content,
          senderId: userId,
          recipientId: null,
          isRead: false,
          readAt: null,
          attachmentUrl: null,
          attachmentName: null,
          messageType: "general",
          isArchived: false,
          contactId: contact.id,
          visibility: "customer",
        })
        .returning();
      res.status(201).json(portalMessageDto(message, userId));
    })
  );
}
