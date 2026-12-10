// WQ1: Receive payment (one receipt applied across several invoices) and Cash sale.
//
// Contract:
//   * every allocation settles through invoices.recordPayment (invoice-payment.service), inside
//     ONE ledger transaction: either every invoice is settled or none is (7.6);
//   * open balances come from the one settlement rule (server/reporting/settlement.ts via
//     getInvoiceBalances); an allocation above an invoice's open balance is a 422;
//   * the amount above the allocations becomes a customer credit (2055) on the payment of the last
//     invoice the receipt settles in full (the payment service's allowCredit path); a bank fee is posted through the ledger
//     kernel: Dr 5110 Bank charges / Cr the bank account, so the bank receives amount - fee;
//   * a cash sale creates, issues (revenue entry) and pays the invoice in one transaction
//     (7.7); the customer is optional and the paid-through cash/bank account is required.
import { journalLine, journalMemo } from "@shared/journal-memo";
import { type Express, type Request, type Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { assertCompanyReachable } from "../middleware/companyRolePolicy";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { DomainError } from "../errors";
import { storage } from "../storage";
import { db } from "../db";
import {
  accounts,
  invoices as invoicesTable,
  invoiceLines,
  journalEntries,
  journalLines,
} from "../../shared/schema";
import {
  cashSaleSchema,
  receivePaymentSchema,
  type CashSaleInput,
  type ReceivePaymentInput,
} from "../../shared/validators/sales-documents";
import type { CreateInvoiceInput } from "../../shared/validators/invoices";
import { fromFils, mulRate, toFils } from "../../shared/money";
import { defaultChartOfAccounts } from "../defaultChartOfAccounts";
import { getInvoiceBalances } from "../services/invoice-balances";
import { assertCashOrBankAccount, recordInvoicePayment } from "../services/invoice-payment.service";
import { issueInvoiceInTx, isIssuedStatus } from "../services/invoice-posting.service";
import { allocateInvoiceNumber } from "../services/invoice-numbering.service";
import { claimInvoiceSlot } from "../services/billing/invoice-quota";
import {
  assertNotFutureDate,
  assertPeriodNotLocked,
  lockPeriodPolicy,
} from "../services/period-lock.service";
import { bankCurrencyOf } from "../services/fx/bank-currency";
import { loadBaseCurrency, postJournal, withLedgerTx, type LedgerTx } from "../ledger";
import { emitDomainEvent } from "../platform/domain-events";
import { recordAudit } from "../services/audit.service";
import { recordFirstActionSafe } from "../services/growth/activation-ledger";
import { isB2cCashSale } from "../services/einvoice/applicability";
import {
  claimRequestKey,
  markReplayed,
  peekRequestKey,
  requestScope,
  requestResultGone,
  storeRequestKey,
  type RequestKeyResult,
} from "../services/request-keys";
import { idOf, idsOf, liveInvoicePayments } from "../services/request-key-replays";
import { lineRow, prepareNewDocument } from "./invoices.routes";

const userOf = (req: Request): string => (req as Request & { user: { id: string } }).user.id;
const toDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

export const BANK_CHARGES_CODE = "5110";
/** Customer name stored on a cash sale with no customer. */
export const CASH_CUSTOMER_NAME = "Cash customer";

async function assertCompanyAccess(req: Request, companyId: string): Promise<void> {
  await assertCompanyReachable(req.user!, companyId);
}

async function bankChargesAccountId(companyId: string, tx: LedgerTx): Promise<string> {
  const find = async () => {
    const [row] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.companyId, companyId), eq(accounts.code, BANK_CHARGES_CODE)));
    return row?.id ?? null;
  };
  const existing = await find();
  if (existing) return existing;
  const tpl = defaultChartOfAccounts.find((a) => a.code === BANK_CHARGES_CODE);
  await tx
    .insert(accounts)
    .values({
      companyId,
      code: BANK_CHARGES_CODE,
      nameEn: tpl?.nameEn ?? "Bank Charges & Fees",
      nameAr: tpl?.nameAr ?? "الرسوم والعمولات البنكية",
      type: "expense",
      subType: tpl?.subType ?? "operating_expense",
      isSystemAccount: true,
    })
    .onConflictDoNothing();
  const id = await find();
  if (!id) throw new DomainError("BANK_CHARGES_ACCOUNT_MISSING", 422);
  return id;
}

const OPEN_RECEIVABLE = new Set(["sent", "posted", "partial", "viewed", "overdue"]);

export function registerSalesReceiptRoutes(app: Express) {
  // ── Open invoices of one customer, oldest due first (Receive payment picker) ──
  app.get(
    "/api/companies/:companyId/receive-payments/open-invoices",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      await assertCompanyAccess(req, companyId);
      const contactId =
        typeof req.query.contactId === "string" && /^[0-9a-f-]{36}$/i.test(req.query.contactId)
          ? req.query.contactId
          : null;
      const name = typeof req.query.customerName === "string" ? req.query.customerName.trim() : "";
      if (!contactId && !name) return res.json([]);
      const rows = await db
        .select()
        .from(invoicesTable)
        .where(
          and(
            eq(invoicesTable.companyId, companyId),
            inArray(invoicesTable.invoiceType, ["invoice", "debit_note"]),
            inArray(invoicesTable.status, [...OPEN_RECEIVABLE]),
            contactId
              ? eq(invoicesTable.contactId, contactId)
              : eq(invoicesTable.customerName, name)
          )
        );
      const balances = await getInvoiceBalances(
        companyId,
        rows.map((r: { id: string }) => r.id)
      );
      const out = rows
        .map((r: typeof invoicesTable.$inferSelect) => ({
          id: r.id,
          number: r.number,
          date: r.date ? new Date(r.date).toISOString().slice(0, 10) : null,
          dueDate: r.dueDate ? new Date(r.dueDate).toISOString().slice(0, 10) : null,
          currency: r.currency,
          exchangeRate: Number(r.exchangeRate) || 1,
          total: Number(r.total),
          openBalance: balances.get(r.id)?.openBalance ?? 0,
        }))
        .filter((r: { openBalance: number }) => r.openBalance > 0)
        .sort((a: { dueDate: string | null; date: string | null }, b: typeof a) =>
          `${a.dueDate ?? a.date}` < `${b.dueDate ?? b.date}` ? -1 : 1
        );
      res.json(out);
    })
  );

  // ── Receive payment: one receipt over several invoices ──────────────────
  app.post(
    "/api/companies/:companyId/receive-payments",
    authMiddleware,
    requireCustomer,
    strictBody(receivePaymentSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const userId = userOf(req);
      await assertCompanyAccess(req, companyId);
      const body = parsedBody<ReceivePaymentInput>(req);
      const date = toDate(body.date);
      // T-1099: an optional Idempotency-Key; a repeat is looked up before the period, account and
      // balance checks (a faithful retry would otherwise be refused as exceeding the balance).
      const keyScope = requestScope(req, {
        companyId,
        userId,
        operation: "receipt.receive",
        target: "company",
        body,
      });
      if (keyScope) {
        const hit = await peekRequestKey(keyScope);
        if (hit) return replayReceivePayment(res, companyId, body, hit);
      }
      await assertPeriodNotLocked(companyId, date);
      assertNotFutureDate(date);
      await assertCashOrBankAccount(companyId, body.paymentAccountId);

      const ids = body.allocations.map((a) => a.invoiceId);
      const rows: Array<typeof invoicesTable.$inferSelect> = await db
        .select()
        .from(invoicesTable)
        .where(and(eq(invoicesTable.companyId, companyId), inArray(invoicesTable.id, ids)));
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const id of ids) {
        // Another tenant's invoice is a 404, never an existence oracle.
        if (!byId.has(id)) throw new DomainError("INVOICE_NOT_FOUND", 404, { invoiceId: id });
      }
      const currencies = new Set(rows.map((r) => r.currency));
      if (currencies.size > 1) {
        throw new DomainError(
          "RECEIPT_CURRENCY_MIXED",
          422,
          { currencies: [...currencies] },
          "A receipt applies to invoices in one currency"
        );
      }
      const customers = new Set(rows.map((r) => r.contactId ?? `name:${r.customerName}`));
      const expected = body.contactId
        ? body.contactId
        : body.customerName
          ? `name:${body.customerName.trim()}`
          : null;
      if (customers.size > 1 || (expected && !customers.has(expected))) {
        throw new DomainError(
          "RECEIPT_CUSTOMER_MISMATCH",
          422,
          undefined,
          "Every invoice on a receipt belongs to the same customer"
        );
      }
      const balances = await getInvoiceBalances(companyId, ids);
      for (const a of body.allocations) {
        const inv = byId.get(a.invoiceId)!;
        if (inv.invoiceType === "credit_note" || !isIssuedStatus(inv.status)) {
          throw new DomainError(
            "INVOICE_NOT_OPEN",
            422,
            { invoiceId: inv.id, number: inv.number, status: inv.status },
            `Invoice ${inv.number} is not open for payment`
          );
        }
        const openFils = toFils(balances.get(inv.id)?.openBalance ?? 0, { rounding: "halfUp" });
        if (a.amount > openFils) {
          throw new DomainError(
            "ALLOCATION_EXCEEDS_BALANCE",
            422,
            { invoiceId: inv.id, number: inv.number, open: fromFils(openFils) },
            `The amount applied to ${inv.number} is more than its open balance ${fromFils(openFils)}`
          );
        }
      }
      const appliedFils = body.allocations.reduce((s, a) => s + a.amount, 0);
      const creditFils = body.amount - appliedFils;
      const feeFils = body.bankFee ?? 0;
      // The unapplied amount becomes customer credit on the payment of an invoice this receipt
      // settles in full. On a part-paid invoice the payment service would absorb it as more A/R
      // settlement (only the part above the open balance is credit), contradicting the
      // customerCredit this route reports. So the host is the last fully settled allocation.
      let creditHostIndex = -1;
      body.allocations.forEach((a, i) => {
        if (
          a.amount === toFils(balances.get(a.invoiceId)?.openBalance ?? 0, { rounding: "halfUp" })
        )
          creditHostIndex = i;
      });
      if (creditFils > 0 && creditHostIndex < 0) {
        throw new DomainError(
          "CREDIT_NEEDS_SETTLED_INVOICE",
          422,
          { fields: { amount: [`${fromFils(creditFils)} is not applied to any invoice`] } },
          `${fromFils(creditFils)} of the payment is not applied. Apply it to the open invoices, ` +
            `or settle at least one invoice in full so the rest is kept as customer credit`
        );
      }
      if (feeFils > 0) {
        const baseCurrency = await loadBaseCurrency(companyId);
        const bankCur = (await bankCurrencyOf(companyId, body.paymentAccountId)) ?? baseCurrency;
        if (bankCur !== baseCurrency) {
          throw new DomainError(
            "BANK_FEE_BASE_CURRENCY_ONLY",
            422,
            { fields: { bankFee: [`Record the fee on a ${baseCurrency} account`] } },
            `A bank fee can be recorded on a ${baseCurrency} bank account`
          );
        }
      }

      const outcome = await withLedgerTx(async (tx) => {
        if (keyScope) {
          const hit = await claimRequestKey(tx, keyScope);
          if (hit) return { replay: hit };
        }
        const payments: Array<{
          invoiceId: string;
          paymentId: string;
          journalEntryId: string;
          status: string;
        }> = [];
        for (let i = 0; i < body.allocations.length; i++) {
          const a = body.allocations[i];
          const host = i === creditHostIndex;
          const amountFils = host ? a.amount + creditFils : a.amount;
          const r = await recordInvoicePayment({
            invoiceId: a.invoiceId,
            companyId,
            amount: Number(fromFils(amountFils)),
            date,
            method: body.method || "bank",
            reference: body.reference ?? null,
            notes: body.notes ?? null,
            paymentAccountId: body.paymentAccountId,
            paymentExchangeRate: body.exchangeRate ?? null,
            createdBy: userId,
            allowCredit: host && creditFils > 0,
            tx,
          });
          payments.push({
            invoiceId: a.invoiceId,
            paymentId: r.payment.id,
            journalEntryId: r.journalEntryId,
            status: r.invoice.status,
          });
        }
        let feeEntryId: string | null = null;
        if (feeFils > 0) {
          // The fee limit is what the payment journals actually debited to the (base-currency)
          // bank account: payment-date rate or its fallback, per-allocation rounding, any excess.
          // Throwing here rolls every payment back and drops their after-commit work.
          const cashLines: Array<{ debit: number }> = await tx
            .select({ debit: journalLines.debit })
            .from(journalLines)
            .where(
              and(
                inArray(
                  journalLines.entryId,
                  payments.map((p) => p.journalEntryId)
                ),
                eq(journalLines.accountId, body.paymentAccountId)
              )
            );
          const receivedBaseFils = cashLines.reduce(
            (s, l) => s + toFils(l.debit, { rounding: "halfUp" }),
            0
          );
          if (feeFils >= receivedBaseFils) {
            throw new DomainError(
              "BANK_FEE_TOO_LARGE",
              422,
              { fields: { bankFee: ["The fee must be less than the amount received"] } },
              "The bank fee must be less than the amount received"
            );
          }
          // Only once the fee is accepted, and in this transaction: a rejected or failed receipt
          // leaves no newly created bank charges account behind.
          const feeAccountId = await bankChargesAccountId(companyId, tx);
          const { entry } = await postJournal(
            {
              companyId,
              date: body.date,
              ...(body.reference
                ? journalMemo("bankFeeRef", { ref: body.reference })
                : journalMemo("bankFee")),
              status: "posted",
              source: "customer_receipt_fee",
              sourceId: payments[0]?.paymentId ?? null,
              lines: [
                {
                  accountId: feeAccountId,
                  debitFils: feeFils,
                  ...journalLine("bankFeeLine"),
                },
                {
                  accountId: body.paymentAccountId,
                  creditFils: feeFils,
                  ...journalLine("bankFeeLine"),
                },
              ],
            },
            { actorId: userId, tx }
          );
          feeEntryId = entry.id;
        }
        if (keyScope) {
          await storeRequestKey(tx, keyScope, {
            paymentIds: payments.map((p) => p.paymentId),
            feeEntryId,
          });
        }
        return { replay: null, payments, feeEntryId };
      });
      if (outcome.replay) return replayReceivePayment(res, companyId, body, outcome.replay);
      const result = outcome;

      await recordAudit({
        userId,
        companyId,
        action: "invoice.receive_payment",
        entityType: "invoice",
        entityId: result.payments[0]?.invoiceId ?? null,
        before: null,
        after: {
          amount: fromFils(body.amount),
          applied: fromFils(appliedFils),
          customerCredit: fromFils(creditFils),
          bankFee: fromFils(feeFils),
          invoices: result.payments.map((p) => p.invoiceId),
        },
        req,
      });
      res.status(201).json({
        payments: result.payments,
        applied: fromFils(appliedFils),
        customerCredit: fromFils(creditFils),
        bankFee: fromFils(feeFils),
        feeEntryId: result.feeEntryId,
      });
    })
  );

  // ── Cash sale: invoice issued and paid in one transaction ───────────────
  app.post(
    "/api/companies/:companyId/cash-sales",
    authMiddleware,
    requireCustomer,
    strictBody(cashSaleSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const userId = userOf(req);
      await assertCompanyAccess(req, companyId);
      const body = parsedBody<CashSaleInput>(req);
      const invoiceDate = toDate(body.date);
      // T-1099: an optional Idempotency-Key; a repeat is looked up before the period and account checks.
      const keyScope = requestScope(req, {
        companyId,
        userId,
        operation: "invoice.cash_sale",
        target: "company",
        body,
      });
      if (keyScope) {
        const hit = await peekRequestKey(keyScope);
        if (hit) return replayCashSale(res, companyId, hit);
      }
      await assertPeriodNotLocked(companyId, invoiceDate);
      assertNotFutureDate(invoiceDate);
      await assertCashOrBankAccount(companyId, body.paymentAccountId);
      const { paymentAccountId, method, reference, customerName, ...invoiceBody }: CashSaleInput =
        body;
      const doc = await prepareNewDocument(companyId, {
        ...invoiceBody,
        customerName: customerName?.trim() || (body.contactId ? undefined : CASH_CUSTOMER_NAME),
        paymentTerms: "due_on_receipt",
        dueDate: body.date,
      } as CreateInvoiceInput);

      const outcome = await withLedgerTx(async (tx) => {
        if (keyScope) {
          const hit = await claimRequestKey(tx, keyScope);
          if (hit) return { replay: hit };
        }
        // CASH-SERIES: cash sales take numbers only from their own series (Settings › Numbering),
        // allocated inside this transaction, so a failed save rolls the counter back too.
        // Same lock order as every creation path: period policy first, then the invoice allowance.
        await lockPeriodPolicy(tx, companyId, "shared");
        await claimInvoiceSlot(tx, companyId);
        const number = await allocateInvoiceNumber(companyId, "cash_sale", invoiceDate, tx);
        const [inserted] = await tx
          .insert(invoicesTable)
          .values({
            companyId,
            number,
            ...doc.header,
            dueDate: invoiceDate,
            date: invoiceDate,
            supplyDate: body.supplyDate ? toDate(body.supplyDate) : null,
            currency: doc.currency,
            exchangeRate: doc.rate,
            baseCurrencyAmount: Number(fromFils(mulRate(doc.totals.totalFils || 0, doc.rate) || 0)),
            subtotal: Number(fromFils(doc.totals.subtotalFils)),
            vatAmount: Number(fromFils(doc.totals.vatFils)),
            total: Number(fromFils(doc.totals.totalFils)),
            discountType: body.discountType ?? null,
            discountValue: body.discountValue ?? null,
            discountAmount: Number(fromFils(doc.totals.discountFils)),
            reverseCharge: body.reverseCharge ?? false,
            notes: body.notes ?? null,
            templateId: body.templateId ?? null,
            documentLanguage: body.documentLanguage ?? null,
            source: "cash_sale",
            buyerType: body.buyerType,
            status: "draft",
            invoiceType: "invoice",
          })
          .returning();
        for (const r of doc.rows) await tx.insert(invoiceLines).values(lineRow(inserted.id, r));
        const issued = await issueInvoiceInTx(tx, inserted.id, companyId, userId, "sent");
        const paid = await recordInvoicePayment({
          invoiceId: inserted.id,
          companyId,
          amount: Number(fromFils(doc.totals.totalFils)),
          date: invoiceDate,
          method: method || "cash",
          reference: reference ?? null,
          notes: null,
          paymentAccountId,
          createdBy: userId,
          tx,
          // The payment settles at the rate the invoice was booked at, so no FX line appears.
          paymentExchangeRate: issued.invoice.exchangeRate,
        });
        if (keyScope) {
          await storeRequestKey(tx, keyScope, {
            invoiceId: inserted.id,
            paymentId: paid.payment.id,
          });
        }
        return {
          replay: null,
          invoice: paid.invoice,
          issued: issued.invoice,
          rateOverride: issued.rateOverride ?? null,
          payment: paid.payment,
          paid,
          einvoiceApplicable: !isB2cCashSale(paid.invoice),
        };
      });

      if (outcome.replay) return replayCashSale(res, companyId, outcome.replay);
      const result = outcome;

      // C2 growth ledger: a committed cash sale is first-eligible-action evidence (recorded after
      // commit, never throws; the per-company key means only the first ever counts).
      await recordFirstActionSafe({
        companyId,
        source: "cash_sale_issued",
        sourceRef: result.invoice.id,
        occurredAt: result.issued.issuedAt ?? new Date(),
        actor: userId,
      });
      emitDomainEvent("invoice.created", {
        companyId,
        entityId: result.invoice.id,
        number: result.invoice.number,
        totalFils: doc.totals.totalFils,
        actorUserId: userId,
      });
      emitDomainEvent("invoice.issued", {
        companyId,
        entityId: result.invoice.id,
        number: result.invoice.number,
        totalFils: doc.totals.totalFils,
        actorUserId: userId,
      });
      await recordAudit({
        userId,
        companyId,
        action: "invoice.cash_sale",
        entityType: "invoice",
        entityId: result.invoice.id,
        before: null,
        after: {
          number: result.invoice.number,
          total: result.invoice.total,
          status: result.invoice.status,
          paymentId: result.payment.id,
          ...(result.rateOverride ? { rateOverride: result.rateOverride } : {}),
        },
        req,
      });
      const lines = await storage.getInvoiceLinesByInvoiceId(result.invoice.id);
      res.status(201).json({
        ...result.invoice,
        einvoiceApplicable: result.einvoiceApplicable,
        lines,
        payment: result.payment,
        journalEntryId: result.paid.journalEntryId,
      });
    })
  );
}

/** T-1099: the stored result of a repeated keyed receipt, as the original response (nothing posted). */
async function replayReceivePayment(
  res: Response,
  companyId: string,
  body: ReceivePaymentInput,
  stored: RequestKeyResult
) {
  const paymentIds = idsOf(stored, "paymentIds");
  const rows = await liveInvoicePayments(companyId, paymentIds);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const feeEntryId = typeof stored.feeEntryId === "string" ? stored.feeEntryId : null;
  if (feeEntryId) {
    const [fee] = await db
      .select({ reversedBy: journalEntries.reversedByEntryId })
      .from(journalEntries)
      .where(and(eq(journalEntries.id, feeEntryId), eq(journalEntries.companyId, companyId)));
    if (!fee || fee.reversedBy) throw requestResultGone();
  }
  const statuses = await db
    .select({ id: invoicesTable.id, status: invoicesTable.status })
    .from(invoicesTable)
    .where(
      and(
        eq(invoicesTable.companyId, companyId),
        inArray(
          invoicesTable.id,
          rows.map((r) => r.invoiceId)
        )
      )
    );
  const statusOf = new Map(statuses.map((r) => [r.id, r.status]));
  const appliedFils = body.allocations.reduce((sum, a) => sum + a.amount, 0);
  markReplayed(res);
  res.status(201).json({
    payments: paymentIds.map((id) => {
      const p = byId.get(id)!;
      return {
        invoiceId: p.invoiceId,
        paymentId: p.id,
        journalEntryId: p.journalEntryId,
        status: statusOf.get(p.invoiceId),
      };
    }),
    applied: fromFils(appliedFils),
    customerCredit: fromFils(body.amount - appliedFils),
    bankFee: fromFils(body.bankFee ?? 0),
    feeEntryId,
  });
}

/** T-1099: the stored result of a repeated keyed cash sale, as the original response (nothing posted). */
async function replayCashSale(res: Response, companyId: string, stored: RequestKeyResult) {
  const [payment] = await liveInvoicePayments(companyId, [idOf(stored, "paymentId")]);
  const [invoice] = await db
    .select()
    .from(invoicesTable)
    .where(
      and(eq(invoicesTable.id, idOf(stored, "invoiceId")), eq(invoicesTable.companyId, companyId))
    );
  if (!invoice || invoice.status === "void" || payment.invoiceId !== invoice.id) {
    throw requestResultGone();
  }
  const lines = await storage.getInvoiceLinesByInvoiceId(invoice.id);
  markReplayed(res);
  res.status(201).json({
    ...invoice,
    einvoiceApplicable: !isB2cCashSale(invoice),
    lines,
    payment,
    journalEntryId: payment.journalEntryId,
  });
}
