/**
 * Online invoice payment (W4-D, R16-14).
 *
 *   createPaymentLink   one active link per invoice; amount = the invoice's open balance (fils)
 *   startCheckout       hosted checkout session at the provider (Stripe Checkout)
 *   handleGatewayWebhook verified, idempotent event → invoices.recordPayment (ledger, once),
 *                        gateway fee to Bank Charges, receipt email to the customer
 *
 * With no live/sandbox provider nothing is offered: paymentsAvailability() reports
 * requires_external and the UI shows no Pay button.
 */
import { membershipInForceRaw } from "../firm/link-window";
import { todayDubai } from "@shared/accounting-date";
import { journalLine, journalMemo } from "@shared/journal-memo";
import crypto from "crypto";
import { and, count, desc, eq, gt, inArray } from "drizzle-orm";
import { db, pool } from "../../db";
import {
  accounts,
  activityLogs,
  companies,
  customerContacts,
  invoicePayments,
  invoices,
  paymentGatewayEvents,
  paymentLinks,
  type Invoice,
  type PaymentLink,
} from "../../../shared/schema";
import { DomainError } from "../../errors";
import { createLogger } from "../../config/logger";
import { has, resolve } from "../../platform/service-registry";
import { postJournal, withLedgerTx, type LedgerTx } from "../../ledger";
import { PAYMENT_REVERSAL_METHOD } from "../../reporting/settlement";
import { fromFils } from "../../../shared/money";
import { marketingBrand as PRODUCT_NAME } from "../../../shared/marketing-brand";
import { invoiceOpenFils, isIssuedStatus, lockInvoice } from "../invoice-posting.service";
import { buildReceiptEmail, sendEmail } from "../email.service";
import { resolveEmailLanguage } from "../email-layout";
import type { CapabilityStatus } from "../../../shared/capabilities";
import { defaultChartOfAccounts } from "../../defaultChartOfAccounts";
import { stripeAdapter } from "./stripe";
import { ngeniusAdapter, telrAdapter, UAE_GATEWAY_ACTIONS } from "./uae-gateways";
import {
  WebhookSignatureError,
  type PaymentProviderAdapter,
  type PaymentProviderId,
  type VerifiedPaymentEvent,
} from "./types";
import type { RecordInvoicePaymentService } from "../invoice-payment.service";
import { toAccountingDate } from "@shared/accounting-date";
import { invoiceHref } from "../../../shared/app-links";
import { notificationCopy } from "../../../shared/server-copy";

export * from "./types";
export { setStripeFetch, signStripePayload, verifyStripeSignature } from "./stripe";

const log = createLogger("invoice-payments");

const ADAPTERS: Record<PaymentProviderId, PaymentProviderAdapter> = {
  stripe: stripeAdapter,
  telr: telrAdapter,
  ngenius: ngeniusAdapter,
};

export const CLEARING_ACCOUNT_CODE = "1025";
export const BANK_CHARGES_CODE = "5110";
const DEFAULT_LINK_DAYS = 30;

export function getPaymentAdapter(id: string): PaymentProviderAdapter | null {
  return (ADAPTERS as Record<string, PaymentProviderAdapter | undefined>)[id] ?? null;
}

const usable = (s: CapabilityStatus) => s === "live" || s === "sandbox";

/** The provider to use: INVOICE_PAYMENTS_PROVIDER when usable, else the first usable one. */
export function activePaymentAdapter(preferred?: string | null): PaymentProviderAdapter | null {
  const pref = preferred || process.env.INVOICE_PAYMENTS_PROVIDER;
  const p = pref ? getPaymentAdapter(pref) : null;
  if (p && usable(p.status())) return p;
  return Object.values(ADAPTERS).find((a) => usable(a.status())) ?? null;
}

export interface PaymentsAvailability {
  available: boolean;
  status: CapabilityStatus;
  provider: PaymentProviderId | null;
  providers: Array<{
    id: PaymentProviderId;
    status: CapabilityStatus;
    label: { en: string; ar: string };
  }>;
  externalAction: { en: string; ar: string };
}

export function paymentsAvailability(): PaymentsAvailability {
  const active = activePaymentAdapter();
  return {
    available: !!active,
    status: active ? active.status() : "requires_external",
    provider: active?.id ?? null,
    providers: Object.values(ADAPTERS).map((a) => ({
      id: a.id,
      status: a.status(),
      label: a.label,
    })),
    externalAction: active
      ? { en: "", ar: "" }
      : {
          en: `Complete merchant onboarding with a payment gateway: Stripe (STRIPE_SECRET_KEY, INVOICE_PAYMENTS_ENABLED, STRIPE_INVOICE_WEBHOOK_SECRET), ${UAE_GATEWAY_ACTIONS.telr.en}`,
          ar: `أكمل تسجيل التاجر لدى بوابة دفع: Stripe أو ${UAE_GATEWAY_ACTIONS.telr.ar}`,
        },
  };
}

export function sharedInvoicePayment(
  invoice: Pick<Invoice, "status" | "invoiceType">,
  openFils: number
) {
  const payments = paymentsAvailability();
  return {
    available:
      payments.available &&
      openFils > 0 &&
      invoice.status !== "void" &&
      invoice.status !== "paid" &&
      invoice.invoiceType !== "credit_note",
    status: payments.status,
    provider: payments.available ? payments.provider : null,
  };
}

export function publicBaseUrl(): string {
  return (
    process.env.FRONTEND_URL ||
    process.env.AUTH_PUBLIC_URL ||
    "http://localhost:5000"
  ).replace(/\/+$/, "");
}

const hashToken = (raw: string) => crypto.createHash("sha256").update(raw).digest("hex");

async function accountIdByCode(
  companyId: string,
  code: string,
  executor: LedgerTx = db
): Promise<string | null> {
  const [row] = await executor
    .select({ id: accounts.id, type: accounts.type, subType: accounts.subType })
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.code, code)));
  return row?.id ?? null;
}

/** Gateway clearing account (asset/bank, code 1025), created on first use. */
export async function ensureClearingAccount(
  companyId: string,
  executor: LedgerTx = db
): Promise<string> {
  const [row] = await executor
    .select({ id: accounts.id, type: accounts.type, subType: accounts.subType })
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.code, CLEARING_ACCOUNT_CODE)));
  if (row && row.type === "asset" && (row.subType === "bank" || row.subType === "cash")) {
    return row.id;
  }
  if (row) {
    // Code taken by another kind of account: fall back to the main bank account.
    const { defaultPaymentAccountId } = await import("../payment-accounts.service");
    const bank = await defaultPaymentAccountId(companyId, {}, executor);
    if (bank) return bank;
    throw new DomainError("CLEARING_ACCOUNT_UNAVAILABLE", 422);
  }
  await executor
    .insert(accounts)
    .values({
      companyId,
      code: CLEARING_ACCOUNT_CODE,
      nameEn: "Online Payments Clearing (Gateway)",
      nameAr: "حساب مقاصة المدفوعات الإلكترونية",
      description: "Card payments collected by the payment gateway, pending payout (W4-D)",
      type: "asset",
      subType: "bank",
      isSystemAccount: true,
    })
    .onConflictDoNothing();
  const id = await accountIdByCode(companyId, CLEARING_ACCOUNT_CODE, executor);
  if (!id) throw new DomainError("CLEARING_ACCOUNT_UNAVAILABLE", 422);
  return id;
}

async function ensureBankChargesAccount(companyId: string): Promise<string> {
  const existing = await accountIdByCode(companyId, BANK_CHARGES_CODE);
  if (existing) return existing;
  const tpl = defaultChartOfAccounts.find((a) => a.code === BANK_CHARGES_CODE);
  await db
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
  const id = await accountIdByCode(companyId, BANK_CHARGES_CODE);
  if (!id) throw new DomainError("BANK_CHARGES_ACCOUNT_MISSING", 422);
  return id;
}

async function payableInvoice(
  companyId: string,
  invoiceId: string,
  executor: LedgerTx = db
): Promise<Invoice> {
  const [invoice] = await executor
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.companyId, companyId)));
  if (!invoice) throw new DomainError("INVOICE_NOT_FOUND", 404, undefined, "Invoice not found");
  if (invoice.invoiceType === "credit_note" || !isIssuedStatus(invoice.status)) {
    throw new DomainError(
      "INVOICE_NOT_PAYABLE",
      409,
      { status: invoice.status },
      "Only issued, unpaid invoices can be paid online"
    );
  }
  if (invoice.status === "paid") {
    throw new DomainError("INVOICE_ALREADY_PAID", 409, undefined, "This invoice is already paid");
  }
  return invoice as Invoice;
}

export interface PaymentLinkView {
  id: string;
  invoiceId: string;
  provider: string;
  amountFils: number;
  amount: string;
  currency: string;
  status: string;
  expiresAt: Date;
  paidAt: Date | null;
  url?: string;
}

function view(link: PaymentLink, token?: string): PaymentLinkView {
  return {
    id: link.id,
    invoiceId: link.invoiceId,
    provider: link.provider,
    amountFils: link.amountFils,
    amount: fromFils(link.amountFils),
    currency: link.currency,
    status: link.status,
    expiresAt: link.expiresAt,
    paidAt: link.paidAt ?? null,
    ...(token ? { url: `${publicBaseUrl()}/api/portal/pay/${token}` } : {}),
  };
}

/**
 * Create a payment link for the invoice's open balance. Refuses (503
 * PAYMENTS_REQUIRES_EXTERNAL) when no gateway is configured. Active links for the invoice
 * whose amount no longer matches the open balance are cancelled.
 */
export async function createPaymentLink(args: {
  companyId: string;
  invoiceId: string;
  createdBy?: string | null;
  provider?: string | null;
  expiresInDays?: number;
  depositAccountId?: string | null;
}): Promise<{ link: PaymentLink; token: string; view: PaymentLinkView }> {
  const adapter = activePaymentAdapter(args.provider);
  if (!adapter) {
    const a = paymentsAvailability();
    throw new DomainError(
      "PAYMENTS_REQUIRES_EXTERNAL",
      503,
      { status: a.status, externalAction: a.externalAction },
      "Online payments are not set up for this deployment"
    );
  }
  return db.transaction(async (tx: LedgerTx) => {
    // Replace takes FOR UPDATE on the company before it checks for links.
    // Take the conflicting lock before reading eligibility, through the insert.
    await tx
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, args.companyId))
      .for("key share");
    const invoice = await payableInvoice(args.companyId, args.invoiceId, tx);
    const openFils = await invoiceOpenFils(tx, invoice);
    if (openFils <= 0) {
      throw new DomainError("INVOICE_ALREADY_PAID", 409, undefined, "Nothing left to pay");
    }
    let depositAccountId = args.depositAccountId ?? null;
    if (depositAccountId) {
      const { assertCashOrBankAccount } = await import("../invoice-payment.service");
      await assertCashOrBankAccount(args.companyId, depositAccountId, tx);
    } else {
      depositAccountId = await ensureClearingAccount(args.companyId, tx);
    }
    await tx
      .update(paymentLinks)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(and(eq(paymentLinks.invoiceId, invoice.id), eq(paymentLinks.status, "active")));
    const token = crypto.randomBytes(24).toString("hex");
    const [link] = await tx
      .insert(paymentLinks)
      .values({
        companyId: args.companyId,
        invoiceId: invoice.id,
        provider: adapter.id,
        tokenHash: hashToken(token),
        amountFils: openFils,
        currency: (invoice.currency || "AED").toUpperCase(),
        status: "active",
        expiresAt: new Date(Date.now() + (args.expiresInDays ?? DEFAULT_LINK_DAYS) * 86_400_000),
        depositAccountId,
        createdBy: args.createdBy ?? null,
      })
      .returning();
    return { link, token, view: view(link, token) };
  });
}

export async function listPaymentLinks(companyId: string, invoiceId: string) {
  const rows = await db
    .select()
    .from(paymentLinks)
    .where(and(eq(paymentLinks.companyId, companyId), eq(paymentLinks.invoiceId, invoiceId)))
    .orderBy(desc(paymentLinks.createdAt));
  return rows.map((r: PaymentLink) => view(r));
}

/**
 * T-782: gateway events held for review. This happens when the receipt for a gateway payment was
 * recorded in Muhasib, staff then reversed it, and the gateway reported the same payment paid
 * again. The gateway did capture the money, so the payment must be recorded again or refunded
 * by hand. The notification is best-effort; this list is the durable signal. Scoped by the
 * owning payment link's company, newest first. A reviewed event leaves the list.
 */
export async function listPaymentsNeedingReview(
  companyId: string,
  opts: { limit?: number; offset?: number } = {}
) {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 100);
  const offset = Math.max(Math.trunc(opts.offset ?? 0), 0);
  const where = and(
    eq(paymentLinks.companyId, companyId),
    eq(paymentGatewayEvents.outcome, "needs_review")
  );
  const rows = await db
    .select({
      eventId: paymentGatewayEvents.eventId,
      provider: paymentGatewayEvents.provider,
      receivedAt: paymentGatewayEvents.receivedAt,
      detail: paymentGatewayEvents.detail,
      invoiceId: paymentLinks.invoiceId,
      invoiceNumber: invoices.number,
      amountFils: paymentLinks.amountFils,
      currency: paymentLinks.currency,
    })
    .from(paymentGatewayEvents)
    .innerJoin(paymentLinks, eq(paymentLinks.id, paymentGatewayEvents.paymentLinkId))
    .innerJoin(invoices, eq(invoices.id, paymentLinks.invoiceId))
    .where(where)
    .orderBy(desc(paymentGatewayEvents.receivedAt), desc(paymentGatewayEvents.eventId))
    .limit(limit)
    .offset(offset);
  const [{ total }] = await db
    .select({ total: count() })
    .from(paymentGatewayEvents)
    .innerJoin(paymentLinks, eq(paymentLinks.id, paymentGatewayEvents.paymentLinkId))
    .where(where);
  return {
    total: Number(total),
    limit,
    offset,
    items: rows.map((r) => {
      // detail holds the gateway payment reference and the captured amount (older rows: none).
      let d: { reference?: string; amountFils?: number } = {};
      try {
        d = r.detail ? JSON.parse(r.detail) : {};
      } catch {
        d = {};
      }
      return {
        eventId: r.eventId,
        provider: r.provider,
        reference: d.reference ?? `${r.provider}:${r.eventId}`,
        invoiceId: r.invoiceId,
        invoiceNumber: r.invoiceNumber,
        amount: Number(fromFils(typeof d.amountFils === "number" ? d.amountFils : r.amountFils)),
        // "gateway": the captured amount stored with the event; "link": older rows with no detail
        // fall back to the payment link amount.
        amountSource: typeof d.amountFils === "number" ? ("gateway" as const) : ("link" as const),
        currency: r.currency,
        receivedAt: r.receivedAt.toISOString(),
      };
    }),
  };
}

/**
 * T-782: mark a held event reviewed so it leaves the list. One transaction: the outcome moves
 * from needs_review to reviewed (scoped by the payment link's company; another company's event
 * is a 404), a link still 'processing' is cancelled (T-2005), and an activity log row is written.
 */
export async function resolvePaymentNeedingReview(
  companyId: string,
  provider: string,
  eventId: string,
  userId: string,
  note?: string
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        invoiceId: paymentLinks.invoiceId,
        linkId: paymentLinks.id,
      })
      .from(paymentGatewayEvents)
      .innerJoin(paymentLinks, eq(paymentLinks.id, paymentGatewayEvents.paymentLinkId))
      .where(
        and(
          eq(paymentLinks.companyId, companyId),
          eq(paymentGatewayEvents.provider, provider),
          eq(paymentGatewayEvents.eventId, eventId),
          eq(paymentGatewayEvents.outcome, "needs_review")
        )
      );
    if (!row) throw new DomainError("PAYMENT_EVENT_NOT_FOUND", 404);
    const done = await tx
      .update(paymentGatewayEvents)
      .set({ outcome: "reviewed" })
      .where(
        and(
          eq(paymentGatewayEvents.provider, provider),
          eq(paymentGatewayEvents.eventId, eventId),
          eq(paymentGatewayEvents.outcome, "needs_review")
        )
      )
      .returning({ eventId: paymentGatewayEvents.eventId });
    if (!done.length) throw new DomainError("PAYMENT_EVENT_NOT_FOUND", 404);
    // T-2005: the receipt was already reversed through invoices.reversePayment, so the link is
    // left 'processing'. Close it (only from 'processing') so it is not stale, so replace
    // restore (backup.service.ts) is no longer blocked by an in-flight link, and so the link
    // is claimable again ('cancelled' is claimable). It never blocked new checkouts:
    // checkoutForInvoice creates a fresh link. No settlement or ledger writes here.
    const closed = await tx
      .update(paymentLinks)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(
        and(
          eq(paymentLinks.id, row.linkId),
          eq(paymentLinks.companyId, companyId),
          eq(paymentLinks.status, "processing")
        )
      )
      .returning({ id: paymentLinks.id });
    await tx.insert(activityLogs).values({
      userId,
      companyId,
      action: "payment_link.review_resolved",
      entityType: "invoice",
      entityId: row.invoiceId,
      description: `${closed.length ? "Payment link cancelled. " : ""}Gateway payment ${eventId} marked reviewed${note ? `: ${note}` : ""}`,
    });
  });
}

export async function cancelPaymentLink(companyId: string, linkId: string): Promise<boolean> {
  const rows = await db
    .update(paymentLinks)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(
      and(
        eq(paymentLinks.id, linkId),
        eq(paymentLinks.companyId, companyId),
        eq(paymentLinks.status, "active")
      )
    )
    .returning({ id: paymentLinks.id });
  return rows.length > 0;
}

export async function findLinkByToken(token: string): Promise<PaymentLink | null> {
  if (!/^[0-9a-f]{48}$/i.test(token)) return null;
  const [row] = await db
    .select()
    .from(paymentLinks)
    .where(eq(paymentLinks.tokenHash, hashToken(token.toLowerCase())));
  return (row as PaymentLink) ?? null;
}

/** Create (or reuse) a checkout session for an active link and return the provider URL. */
export async function startCheckout(
  link: PaymentLink,
  urls: { successUrl: string; cancelUrl: string }
): Promise<{ url: string }> {
  if (link.status !== "active") {
    throw new DomainError(
      "PAYMENT_LINK_INACTIVE",
      410,
      { status: link.status },
      "This payment link is no longer active"
    );
  }
  if (new Date(link.expiresAt).getTime() < Date.now()) {
    await db
      .update(paymentLinks)
      .set({ status: "expired", updatedAt: new Date() })
      .where(eq(paymentLinks.id, link.id));
    throw new DomainError("PAYMENT_LINK_EXPIRED", 410, undefined, "This payment link has expired");
  }
  const adapter = getPaymentAdapter(link.provider);
  if (!adapter || !usable(adapter.status())) {
    throw new DomainError(
      "PAYMENTS_REQUIRES_EXTERNAL",
      503,
      undefined,
      "Online payments are not available"
    );
  }
  const [invoice] = await db.select().from(invoices).where(eq(invoices.id, link.invoiceId));
  const [company] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, link.companyId));
  let email: string | null = null;
  if (invoice?.contactId) {
    const [c] = await db
      .select({ email: customerContacts.email })
      .from(customerContacts)
      .where(eq(customerContacts.id, invoice.contactId));
    email = c?.email ?? null;
  }
  const session = await adapter.createCheckoutSession({
    linkId: link.id,
    invoiceId: link.invoiceId,
    invoiceNumber: invoice?.number ?? "",
    companyName: company?.name ?? "",
    amountFils: link.amountFils,
    currency: link.currency,
    customerEmail: email,
    successUrl: urls.successUrl,
    cancelUrl: urls.cancelUrl,
    expiresAt: new Date(link.expiresAt),
  });
  await db.transaction(async (tx: LedgerTx) => {
    // Replace locks payment links before checking them. Publish the URL only
    // if the link is still usable after the gateway request and any restore.
    const [current] = await tx
      .select({ status: paymentLinks.status, expiresAt: paymentLinks.expiresAt })
      .from(paymentLinks)
      .where(eq(paymentLinks.id, link.id))
      .for("no key update");
    if (current?.status !== "active") {
      throw new DomainError(
        "PAYMENT_LINK_INACTIVE",
        410,
        { status: current?.status },
        "This payment link is no longer active"
      );
    }
    if (current.expiresAt.getTime() < Date.now()) {
      throw new DomainError(
        "PAYMENT_LINK_EXPIRED",
        410,
        undefined,
        "This payment link has expired"
      );
    }
    await tx
      .update(paymentLinks)
      .set({
        providerSessionId: session.sessionId,
        providerUrl: session.url,
        updatedAt: new Date(),
      })
      .where(eq(paymentLinks.id, link.id));
  });
  return { url: session.url };
}

/** Pay an invoice from a customer surface: reuse the active link or create one, then check out. */
export async function checkoutForInvoice(args: {
  companyId: string;
  invoiceId: string;
  successUrl: string;
  cancelUrl: string;
}): Promise<{ url: string; amountFils: number; currency: string }> {
  const invoice = await payableInvoice(args.companyId, args.invoiceId);
  const openFils = await invoiceOpenFils(db, invoice);
  const [existing] = await db
    .select()
    .from(paymentLinks)
    .where(
      and(
        eq(paymentLinks.invoiceId, invoice.id),
        eq(paymentLinks.status, "active"),
        gt(paymentLinks.expiresAt, new Date())
      )
    )
    .orderBy(desc(paymentLinks.createdAt))
    .limit(1);
  let link = existing as PaymentLink | undefined;
  if (!link || link.amountFils !== openFils) {
    link = (await createPaymentLink({ companyId: args.companyId, invoiceId: invoice.id })).link;
  }
  const { url } = await startCheckout(link, args);
  return { url, amountFils: link.amountFils, currency: link.currency };
}

async function companyActor(companyId: string, preferred?: string | null): Promise<string> {
  if (preferred) return preferred;
  const { rows } = await pool.query(
    `SELECT user_id FROM company_users cu WHERE company_id = $1 AND ${membershipInForceRaw("cu")}
      ORDER BY (role = 'owner') DESC, created_at ASC LIMIT 1`,
    [companyId]
  );
  if (!rows[0]) throw new DomainError("NO_COMPANY_USER", 409);
  return rows[0].user_id as string;
}

/** A 'processing' gateway event older than this is treated as a crashed run and reclaimed (T-652). */
export const GATEWAY_EVENT_LEASE_MINUTES = 10;

export interface WebhookOutcome {
  status: "processed" | "duplicate" | "ignored" | "in_progress" | "needs_review";
  paymentId?: string;
  invoiceStatus?: string;
  /** Stored in payment_gateway_events.detail (not returned to the webhook caller). */
  detail?: string;
}

/**
 * Verify, de-duplicate and apply a gateway webhook. A paid event posts exactly one invoice
 * payment through invoices.recordPayment. Throws WebhookSignatureError for a bad signature.
 */
export async function handleGatewayWebhook(
  providerId: string,
  rawBody: string,
  headers: Record<string, string | undefined>
): Promise<WebhookOutcome> {
  const adapter = getPaymentAdapter(providerId);
  if (!adapter) throw new DomainError("UNKNOWN_PAYMENT_PROVIDER", 404);
  const event = adapter.verifyWebhook(rawBody, headers);
  if (!event.eventId) throw new WebhookSignatureError("Event has no id");

  const claimed = await pool.query(
    `INSERT INTO payment_gateway_events (provider, event_id, type, outcome)
     VALUES ($1, $2, $3, 'processing') ON CONFLICT DO NOTHING RETURNING event_id`,
    [event.provider, event.eventId, event.type]
  );
  let reclaimed = false;
  if (!claimed.rows.length) {
    // T-652: a run that crashed after claiming leaves the event 'processing' forever. Past the
    // lease, one retry takes it over (the UPDATE is the atomic claim; received_at is the lease).
    const taken = await pool.query(
      `UPDATE payment_gateway_events SET received_at = now()
        WHERE provider = $1 AND event_id = $2 AND outcome = 'processing'
          AND received_at < now() - ($3::int * interval '1 minute')
        RETURNING event_id`,
      [event.provider, event.eventId, GATEWAY_EVENT_LEASE_MINUTES]
    );
    if (taken.rows.length) {
      reclaimed = true;
    } else {
      const [row] = (
        await pool.query(
          `SELECT outcome FROM payment_gateway_events WHERE provider = $1 AND event_id = $2`,
          [event.provider, event.eventId]
        )
      ).rows;
      // A live lease: the route answers 503 + Retry-After so the provider retries later.
      // Only a row with a finished outcome is a duplicate; a vanished row is retried (503).
      return { status: row && row.outcome !== "processing" ? "duplicate" : "in_progress" };
    }
  }

  const finish = (outcome: string, linkId?: string | null, detail?: string) =>
    pool.query(
      `UPDATE payment_gateway_events SET outcome = $3, payment_link_id = $4, detail = $5
        WHERE provider = $1 AND event_id = $2`,
      [event.provider, event.eventId, outcome, linkId ?? null, detail ?? null]
    );

  try {
    const link = await linkForEvent(event);
    if (!link) {
      await finish("ignored", null, "no matching payment link");
      return { status: "ignored" };
    }
    if (event.kind === "expired" || event.kind === "failed") {
      await finish(event.kind, link.id);
      return { status: "ignored" };
    }
    if (event.kind !== "paid") {
      await finish("ignored", link.id);
      return { status: "ignored" };
    }
    const out = await applyPaidEvent(link, event, adapter, reclaimed);
    await finish(out.status, link.id, out.detail);
    const { detail: _detail, ...outcome } = out;
    return outcome;
  } catch (err) {
    // Let the gateway retry: forget the claim so the next delivery is processed.
    await pool.query(`DELETE FROM payment_gateway_events WHERE provider = $1 AND event_id = $2`, [
      event.provider,
      event.eventId,
    ]);
    throw err;
  }
}

async function linkForEvent(event: VerifiedPaymentEvent): Promise<PaymentLink | null> {
  if (event.linkId && /^[0-9a-f-]{36}$/i.test(event.linkId)) {
    const [row] = await db.select().from(paymentLinks).where(eq(paymentLinks.id, event.linkId));
    if (row && row.provider === event.provider) return row as PaymentLink;
  }
  if (event.sessionId) {
    const [row] = await db
      .select()
      .from(paymentLinks)
      .where(
        and(
          eq(paymentLinks.provider, event.provider),
          eq(paymentLinks.providerSessionId, event.sessionId)
        )
      );
    if (row) return row as PaymentLink;
  }
  return null;
}

/**
 * The invoice payment already recorded for a gateway reference (company and invoice scoped).
 * A payment with a later reversal row (T-122: negative row referencing it) is not live. A
 * same-day reversal deletes the row instead, so a reclaimed event then records the payment
 * again (intended: the customer did pay).
 */
async function findPaymentByReference(
  q: LedgerTx,
  link: PaymentLink,
  reference: string
): Promise<{ liveId: string | null; reversed: boolean }> {
  const rows = await q
    .select({ id: invoicePayments.id })
    .from(invoicePayments)
    .where(
      and(
        eq(invoicePayments.companyId, link.companyId),
        eq(invoicePayments.invoiceId, link.invoiceId),
        eq(invoicePayments.reference, reference)
      )
    );
  if (!rows.length) return { liveId: null, reversed: false };
  const reversals = await q
    .select({ ref: invoicePayments.reference })
    .from(invoicePayments)
    .where(
      and(
        eq(invoicePayments.companyId, link.companyId),
        eq(invoicePayments.invoiceId, link.invoiceId),
        eq(invoicePayments.method, PAYMENT_REVERSAL_METHOD),
        inArray(
          invoicePayments.reference,
          rows.map((r) => r.id)
        )
      )
    );
  const reversedIds = new Set(reversals.map((r) => r.ref));
  const live = rows.find((r) => !reversedIds.has(r.id));
  return { liveId: live?.id ?? null, reversed: !live };
}

/**
 * T-725: tell the company's staff that a gateway payment was held for review. Best-effort and
 * called after the ledger transaction: a failure here is logged and never changes the outcome.
 * The event key is per link and gateway reference, so a redelivered webhook does not notify twice.
 */
async function notifyPaymentNeedsReview(
  link: PaymentLink,
  adapter: PaymentProviderAdapter,
  reference: string
): Promise<void> {
  try {
    const [invoice] = await db
      .select({ number: invoices.number })
      .from(invoices)
      .where(and(eq(invoices.id, link.invoiceId), eq(invoices.companyId, link.companyId)));
    const number = invoice?.number ?? link.invoiceId;
    const { notify } = await import("../notification-engine.service");
    await notify({
      companyId: link.companyId,
      type: "payment.needs_review",
      entityId: link.invoiceId,
      eventKey: `${link.id}:${reference}`,
      ...notificationCopy(
        "notification.paymentNeedsReview.title",
        "notification.paymentNeedsReview.message",
        { number, provider: adapter.label.en }
      ),
      priority: "urgent",
      actionUrl: invoiceHref(link.invoiceId),
      relatedEntityType: "invoice",
    });
  } catch (err) {
    log.error(
      { linkId: link.id, reference, err: (err as Error)?.message },
      "Could not notify the company of a gateway payment held for review"
    );
  }
}

async function applyPaidEvent(
  link: PaymentLink,
  event: VerifiedPaymentEvent,
  adapter: PaymentProviderAdapter,
  reclaimed = false
): Promise<WebhookOutcome> {
  const reference = `${event.provider}:${event.paymentReference ?? event.sessionId ?? event.eventId}`;
  // Claim the link: exactly one paid event can move it to processing. A reclaimed event may
  // also take over a link its crashed run left in 'processing'.
  const claimed = await db
    .update(paymentLinks)
    .set({ status: "processing", updatedAt: new Date() })
    .where(
      and(
        eq(paymentLinks.id, link.id),
        inArray(
          paymentLinks.status,
          reclaimed
            ? ["active", "expired", "cancelled", "processing"]
            : ["active", "expired", "cancelled"]
        )
      )
    )
    .returning({ id: paymentLinks.id });
  if (!claimed.length) {
    if (reclaimed && link.status === "paid") {
      // The crashed run finished the payment and the link but not the event row.
      const found = await findPaymentByReference(db, link, reference);
      if (found.liveId) return { status: "processed", paymentId: found.liveId };
    }
    return { status: "duplicate" };
  }

  const amountFils = event.amountFils ?? link.amountFils;
  if (event.currency && event.currency.toUpperCase() !== link.currency.toUpperCase()) {
    await db
      .update(paymentLinks)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(paymentLinks.id, link.id));
    throw new DomainError("PAYMENT_CURRENCY_MISMATCH", 422, {
      link: link.currency,
      event: event.currency,
    });
  }
  if (!has("invoices.recordPayment")) {
    const { registerInvoicePaymentService } = await import("../invoice-payment.service");
    registerInvoicePaymentService();
  }
  const recordPayment = resolve<RecordInvoicePaymentService>("invoices.recordPayment");
  const actor = await companyActor(link.companyId, link.createdBy);
  const depositAccountId = link.depositAccountId ?? (await ensureClearingAccount(link.companyId));
  let settled:
    | { kind: "reversed" }
    | { kind: "linked" | "recorded"; id: string; invoiceStatus: string };
  try {
    // T-652: for every paid event the lookup and the write share one transaction under the
    // invoice row lock, so a stalled run that resumes after a reclaim cannot record a second
    // payment for the same gateway reference (recordPayment itself has no reference idempotency).
    // T-727: one Dubai business date for the reinstatement (ISO string) and the payment (UTC
    // midnight Date), so a run straddling Dubai midnight cannot split them across two days.
    const businessDate = toAccountingDate(new Date())!;
    settled = await withLedgerTx(async (tx) => {
      const inv = await lockInvoice(tx, link.invoiceId, link.companyId);
      const found = await findPaymentByReference(tx, link, reference);
      if (found.liveId) {
        return { kind: "linked" as const, id: found.liveId, invoiceStatus: inv.status };
      }
      if (found.reversed) return { kind: "reversed" as const };
      // A3 (same rule as recordInvoicePayment): a receipt on a written-off invoice first
      // reinstates the write-off, in this transaction. A fully written-off invoice is 'paid'
      // (terminal), so recordPayment({ tx }) alone would refuse it with INVOICE_TERMINAL.
      if (inv.invoiceType !== "credit_note" && ["paid", "partial"].includes(inv.status)) {
        const { invoiceWrittenOffFils, reinstateWriteOffs } =
          await import("../invoice-payment.service");
        const written = await invoiceWrittenOffFils(tx, link.companyId, inv.id);
        const open = await invoiceOpenFils(tx, inv);
        if (written > 0 && amountFils > open) {
          await reinstateWriteOffs({
            companyId: link.companyId,
            invoiceId: inv.id,
            date: businessDate.businessDate,
            reason: "Bad debt recovered: payment received",
            userId: actor,
            neededFils: amountFils,
            tx,
          });
        }
      }
      const out = await recordPayment({
        tx,
        invoiceId: link.invoiceId,
        companyId: link.companyId,
        amount: Number(fromFils(amountFils)),
        // F06: the Dubai business date (UTC midnight), not the raw instant, which the posting
        // path reads as a UTC date and so booked 00:00-04:00 Dubai receipts to the day before.
        date: businessDate.date,
        method: "online",
        reference,
        notes: `Online payment via ${adapter.label.en} (link ${link.id})`,
        paymentAccountId: depositAccountId,
        createdBy: actor,
        actorUserId: null,
        // The customer has paid this money: any excess over the open balance is a credit.
        allowCredit: true,
      });
      return { kind: "recorded" as const, id: out.payment.id, invoiceStatus: out.invoice.status };
    });
  } catch (err) {
    await db
      .update(paymentLinks)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(paymentLinks.id, link.id));
    throw err;
  }
  if (settled.kind === "reversed") {
    // The payment for this reference was recorded and later reversed: do not re-post it or
    // mark the link paid. A person decides.
    log.warn(
      { linkId: link.id, reference },
      "Gateway payment was already recorded and reversed; link left for review"
    );
    // payment_links.status has no review value (no migration here): the link stays
    // 'processing' (a new paid event cannot claim it) and the event outcome says needs_review.
    // Once staff resolve the event the link is cancelled (T-2005), which is claimable: a later
    // paid event with the same reference (for example Stripe async_payment_succeeded) re-claims
    // it and lands in needs_review again, with no double post.
    // Outside the try above: a notify failure must never reach the catch that resets the link.
    await notifyPaymentNeedsReview(link, adapter, reference);
    // The event's own record of what the gateway reported, shown in the review list (T-782).
    return { status: "needs_review", detail: JSON.stringify({ reference, amountFils }) };
  }
  const result: { payment: { id: string }; invoice: { status: string } } = {
    payment: { id: settled.id },
    invoice: { status: settled.invoiceStatus },
  };

  let feeFils: number | null = null;
  let feeEntryId: string | null = null;
  try {
    feeFils = adapter.fetchFeeFils ? await adapter.fetchFeeFils(event) : null;
    if (feeFils && feeFils > 0) {
      const chargesId = await ensureBankChargesAccount(link.companyId);
      const { entry } = await postJournal(
        {
          companyId: link.companyId,
          date: todayDubai(),
          ...journalMemo("gatewayFee", { provider: event.provider, link: link.id }),
          status: "posted",
          source: "payment_gateway_fee",
          sourceId: link.id,
          idempotencyKey: `gateway_fee:${link.id}`,
          lines: [
            { accountId: chargesId, debitFils: feeFils, ...journalLine("gatewayFeeLine") },
            {
              accountId: depositAccountId,
              creditFils: feeFils,
              ...journalLine("gatewayFeeLine"),
            },
          ],
        },
        { actorId: actor }
      );
      feeEntryId = entry.id;
    }
  } catch (err) {
    // The payment is posted; a missing fee is reported, not hidden.
    log.warn({ err: (err as Error)?.message, linkId: link.id }, "Gateway fee was not booked");
  }

  await db
    .update(paymentLinks)
    .set({
      status: "paid",
      paidAt: new Date(),
      paidAmountFils: amountFils,
      invoicePaymentId: result.payment.id,
      feeFils,
      feeJournalEntryId: feeEntryId,
      updatedAt: new Date(),
    })
    .where(eq(paymentLinks.id, link.id));

  await emailReceipt(link, amountFils).catch((err) =>
    log.warn({ err: (err as Error)?.message, linkId: link.id }, "Receipt email not queued")
  );
  return {
    status: "processed",
    paymentId: result.payment.id,
    invoiceStatus: result.invoice.status,
  };
}

async function emailReceipt(link: PaymentLink, amountFils: number) {
  const [invoice] = await db.select().from(invoices).where(eq(invoices.id, link.invoiceId));
  if (!invoice?.contactId) return;
  const [contact] = await db
    .select()
    .from(customerContacts)
    .where(eq(customerContacts.id, invoice.contactId));
  if (!contact?.email) return;
  const [company] = await db.select().from(companies).where(eq(companies.id, link.companyId));
  const built = buildReceiptEmail({
    company: company ?? { name: PRODUCT_NAME, businessAddress: null, contactEmail: null },
    customerName: contact.name,
    customerNameAr: contact.nameAr ?? null,
    invoiceNumber: invoice.number,
    amount: Number(fromFils(amountFils)),
    currency: link.currency,
    // No provider reference (payment intent / event ids are internal); invoice number and
    // date identify the payment for the customer.
    paidAt: new Date(),
    language: resolveEmailLanguage(null, contact.preferredLanguage),
  });
  await sendEmail(contact.email, built.subject, built.text, {
    html: built.html,
    fromName: company?.name,
    replyTo: company?.contactEmail ?? null,
    companyId: link.companyId,
    category: "payment_receipt",
    relatedEntityType: "invoice",
    relatedEntityId: invoice.id,
    idempotencyKey: `payment_receipt:${link.id}`,
  });
}
