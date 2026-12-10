// Recurring invoice templates (W3-A: R03-12, R03-23).
//
// Templates are validated with the same line contract as invoices (supply type
// per line, discounts; 0% lines need an explicit supply type) and stored as a
// canonical linesJson. Generation (scheduler.service → generateFromTemplate)
// re-validates, computes totals with document-totals, carries the FX rate at
// generation, and posts through invoice-posting (supply-type split). Each
// template chooses draft vs auto-issue and optional auto-send.
import { type Express, type Request, type Response } from "express";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { DomainError } from "../errors";
import { storage } from "../storage";
import { assertCompanyReachable } from "../middleware/company-reachable";
import { requirePermission } from "../middleware/companyRolePolicy";
import { actorFromRequest, assertCompanyPermission } from "../services/approval-rules.service";
import { emailVerificationRefusal } from "../services/security/policy";
import { createLogger } from "../config/logger";
import {
  createRecurringInvoiceSchema,
  updateRecurringInvoiceSchema,
  type CreateRecurringInvoiceInput,
  type UpdateRecurringInvoiceInput,
} from "../../shared/validators/quotes";
import type { InvoiceLineInput } from "../../shared/validators/invoices";
import { assertLineRefs } from "./invoices.routes";
import { newRefsOnly } from "../services/recurring-line-refs";
import { prepareSalesLines } from "../services/invoice-lifecycle";
import { fromFils } from "../../shared/money";
import { customerContacts, type CustomerContact, type RecurringInvoice } from "../../shared/schema";
import { scopedGet } from "../tenancy";
import { loadBaseCurrency } from "../ledger/currency";

const log = createLogger("recurring-invoices");

const userOf = (req: Request): string => (req as Request & { user: { id: string } }).user.id;

/** The body after `strictBody(schema)` replaced it with the parsed, canonical value. */
function validated<T>(req: Request): T {
  return req.body as T;
}
const toDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** Validate template lines and store them canonically (unit price in major units). */
export function canonicalTemplateLines(lines: InvoiceLineInput[]): string {
  const { rows } = prepareSalesLines(
    lines.map((l) => ({
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      vatRate: l.vatRate,
      vatSupplyType: l.vatSupplyType ?? null,
      discountType: l.discountType ?? null,
      discountValue: l.discountValue ?? null,
      productId: l.productId ?? null,
      costCenterId: l.costCenterId ?? null,
      revenueAccountId: l.revenueAccountId ?? null,
      marginScheme: l.marginScheme ?? false,
      marginPurchaseCost: l.marginPurchaseCost ?? null,
    }))
  );
  return JSON.stringify(
    rows.map((r) => ({
      description: r.description,
      quantity: r.quantity,
      unitPrice: fromFils(r.unitPriceFils),
      vatRate: r.vatRate,
      vatSupplyType: r.vatSupplyType,
      ...(r.discountType ? { discountType: r.discountType, discountValue: r.discountValue } : {}),
      ...(r.productId ? { productId: r.productId } : {}),
      ...(r.costCenterId ? { costCenterId: r.costCenterId } : {}),
      // T-1080: income account and profit-margin scheme survive in the template (major units).
      ...(r.revenueAccountId ? { revenueAccountId: r.revenueAccountId } : {}),
      ...(r.marginScheme ? { marginScheme: true, marginPurchaseCost: r.marginPurchaseCost } : {}),
    }))
  );
}

async function templateForUser(userId: string, id: string): Promise<RecurringInvoice> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
  const item = await storage.getRecurringInvoice(id);
  if (!item || !(await storage.hasCompanyAccess(userId, item.companyId))) {
    throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
  }
  return item;
}

/** T-990: a stored contactId must belong to the company (another tenant's or a missing one is a 404). */
async function ownedContact(companyId: string, contactId: string): Promise<CustomerContact> {
  const contact = await scopedGet(customerContacts, companyId, contactId);
  if (!contact) throw new DomainError("CONTACT_NOT_FOUND", 404, { contactId });
  return contact;
}

async function customerNameFor(
  companyId: string,
  contactId: string | null | undefined,
  name: string | undefined
): Promise<string> {
  // Ownership is checked even when a name is supplied, so the template never keeps a foreign id.
  const contact = contactId ? await ownedContact(companyId, contactId) : null;
  if (name && name.trim()) return name.trim();
  if (contact) return contact.name;
  throw new DomainError(
    "CUSTOMER_REQUIRED",
    400,
    { fields: { customerName: ["Customer name or contactId is required"] } },
    "Customer name or contactId is required"
  );
}

export function registerRecurringInvoiceRoutes(app: Express) {
  app.get(
    "/api/companies/:companyId/recurring-invoices",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      res.json(await storage.getRecurringInvoicesByCompanyId(companyId));
    })
  );

  app.get(
    "/api/recurring-invoices/:id",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await templateForUser(userOf(req), req.params.id));
    })
  );

  app.post(
    "/api/companies/:companyId/recurring-invoices",
    authMiddleware,
    requireCustomer,
    requirePermission("ledger.post"),
    strictBody(createRecurringInvoiceSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyReachable(req.user!, companyId);
      const body = validated<CreateRecurringInvoiceInput>(req);
      const customerName = await customerNameFor(companyId, body.contactId, body.customerName);
      // T-1080: product, cost centre and income account must belong to this company.
      await assertLineRefs(companyId, body.lines);
      const item = await storage.createRecurringInvoice({
        companyId,
        customerName,
        customerTrn: body.customerTrn ?? null,
        customerAddress: body.customerAddress ?? null,
        contactId: body.contactId ?? null,
        // T-2015: the DB column default (AED) is only a backstop; the route supplies the value.
        currency: body.currency ?? (await loadBaseCurrency(companyId)),
        frequency: body.frequency,
        startDate: toDate(body.startDate),
        nextRunDate: toDate(body.startDate),
        endDate: body.endDate ? toDate(body.endDate) : null,
        paymentTerms: body.paymentTerms ?? null,
        placeOfSupplyEmirate: body.placeOfSupplyEmirate ?? null,
        autoIssue: body.autoIssue ?? true,
        autoSend: body.autoSend ?? false,
        sendToEmail: body.sendToEmail ?? null,
        linesJson: canonicalTemplateLines(body.lines),
        isActive: true,
        lastGeneratedInvoiceId: null,
        totalGenerated: 0,
      });
      log.info({ id: item.id, companyId }, "Created recurring invoice");
      res.json(item);
    })
  );

  app.patch(
    "/api/recurring-invoices/:id",
    authMiddleware,
    requireCustomer,
    strictBody(updateRecurringInvoiceSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const existing = await templateForUser(userOf(req), req.params.id);
      // Generation posts as the owner: editing a template needs ledger.post even when the central
      // policy runs in report/off mode.
      await assertCompanyPermission(actorFromRequest(req), existing.companyId, ["ledger.post"]);
      const body = validated<UpdateRecurringInvoiceInput>(req);
      const patch: Partial<RecurringInvoice> = {};
      if (body.contactId) {
        // Another tenant's or a missing contact is a 404 and nothing is stored.
        const contact = await ownedContact(existing.companyId, body.contactId);
        patch.customerName = body.customerName?.trim() || contact.name;
      } else if (body.customerName !== undefined) {
        const supplied = body.customerName.trim();
        if (supplied) {
          patch.customerName = supplied;
        } else if (body.contactId === undefined && existing.contactId) {
          // Blank name: fall back to the stored contact's name; a deleted contact keeps the stored name.
          const stored = await scopedGet(customerContacts, existing.companyId, existing.contactId);
          if (stored) patch.customerName = stored.name;
        } else {
          patch.customerName = await customerNameFor(existing.companyId, null, body.customerName);
        }
      }
      // null clears the link (the stored customer name stays).
      if (body.contactId !== undefined) patch.contactId = body.contactId;
      if (body.customerTrn !== undefined) patch.customerTrn = body.customerTrn;
      if (body.customerAddress !== undefined) patch.customerAddress = body.customerAddress;
      if (body.currency !== undefined) patch.currency = body.currency;
      if (body.frequency !== undefined) patch.frequency = body.frequency;
      if (body.startDate !== undefined) patch.startDate = toDate(body.startDate);
      if (body.nextRunDate !== undefined) patch.nextRunDate = toDate(body.nextRunDate);
      if (body.endDate !== undefined) patch.endDate = body.endDate ? toDate(body.endDate) : null;
      if (body.paymentTerms !== undefined) patch.paymentTerms = body.paymentTerms;
      if (body.placeOfSupplyEmirate !== undefined)
        patch.placeOfSupplyEmirate = body.placeOfSupplyEmirate;
      if (body.autoIssue !== undefined) patch.autoIssue = body.autoIssue;
      if (body.autoSend !== undefined) patch.autoSend = body.autoSend;
      if (body.sendToEmail !== undefined) patch.sendToEmail = body.sendToEmail;
      if (body.lines !== undefined) {
        // Only ids this template did not already hold: a stale one must not block other edits.
        await assertLineRefs(existing.companyId, newRefsOnly(body.lines, existing.linesJson));
        patch.linesJson = canonicalTemplateLines(body.lines);
      }
      const autoSend = patch.autoSend ?? existing.autoSend;
      const sendTo = patch.sendToEmail !== undefined ? patch.sendToEmail : existing.sendToEmail;
      // T-355: the scheduler emails the stored address, so gate on the effective state, not on
      // whether this body mentions autoSend.
      if (autoSend) {
        const refusal = await emailVerificationRefusal(userOf(req));
        if (refusal) {
          res.status(403).json(refusal);
          return;
        }
      }
      if (autoSend && !sendTo) {
        throw new DomainError(
          "VALIDATION_ERROR",
          400,
          { fields: { sendToEmail: ["sendToEmail is required when autoSend is on"] } },
          "sendToEmail is required when autoSend is on"
        );
      }
      const item = await storage.updateRecurringInvoice(existing.id, patch);
      log.info({ id: existing.id }, "Updated recurring invoice");
      res.json(item);
    })
  );

  app.patch(
    "/api/recurring-invoices/:id/toggle",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const existing = await templateForUser(userOf(req), req.params.id);
      await assertCompanyPermission(actorFromRequest(req), existing.companyId, ["ledger.post"]);
      if (existing.autoSend && !existing.isActive) {
        const refusal = await emailVerificationRefusal(userOf(req));
        if (refusal) {
          res.status(403).json(refusal);
          return;
        }
      }
      const item = await storage.updateRecurringInvoice(existing.id, {
        isActive: !existing.isActive,
      });
      log.info({ id: existing.id, isActive: item.isActive }, "Toggled recurring invoice");
      res.json(item);
    })
  );

  app.delete(
    "/api/recurring-invoices/:id",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const existing = await templateForUser(userOf(req), req.params.id);
      await assertCompanyPermission(actorFromRequest(req), existing.companyId, ["ledger.post"]);
      await storage.deleteRecurringInvoice(existing.id);
      log.info({ id: existing.id }, "Deleted recurring invoice");
      res.json({ message: "Recurring invoice deleted successfully" });
    })
  );
}
