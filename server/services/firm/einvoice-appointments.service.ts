/**
 * The firm's e-invoicing appointment tracker (one row per client company).
 *
 * Read-only and set-based: a fixed handful of queries however many clients the caller sees
 * (companies, subscriptions and usage counters, invoice and bill counts, plus the one shared
 * state rule `firmEInvoicingStates`, which the firm console column also uses). Nothing here loads journal lines, writes anything or
 * calls a provider. TRN and TIN values are used to compute booleans and never returned.
 *
 * Which companies appear is decided by the caller's scope (`getAccessibleCompanyIds`: firm
 * owners see every firm client, staff see the clients they are assigned to). This module only
 * reads the ids it is given, so another tenant's company cannot appear unless it is passed in.
 */
import { and, count, desc, eq, gte, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { db } from "../../db";
import {
  companies,
  invoices,
  subscriptions,
  usageCounters,
  vendorBills,
} from "../../../shared/schema";
import { EINVOICE_PLAN_ID } from "../../../shared/plans";
import {
  EINVOICE_APPOINTMENT_DEADLINE,
  compareAppointmentRows,
  type EInvoiceAppointmentRow,
  type EInvoiceAppointmentsResponse,
} from "../../../shared/firm-einvoice-appointments";
import { firmEInvoicingStates } from "../einvoice/identity";
import { providerModule } from "../einvoice/providers/registry";
import { subscriptionYearIndex } from "../billing/einvoice-allowance";

/** Invoice statuses that do not count as issued (invoices.status). */
const NOT_ISSUED_INVOICE = ["draft", "void"];
/** Bill statuses that do not count as received (vendor_bills.status). */
const NOT_RECEIVED_BILL = ["draft", "rejected", "void"];

const ANCHOR_PERIOD = "einv-anchor";
const YEAR_PERIOD_PREFIX = "einv-y";

function twelveMonthsBefore(now: Date): Date {
  const since = new Date(now);
  since.setUTCMonth(since.getUTCMonth() - 12);
  return since;
}

export async function listEInvoiceAppointments(
  /** `null` = every client company (platform admin); otherwise the caller's accessible ids. */
  accessibleIds: string[] | null,
  now: Date = new Date()
): Promise<EInvoiceAppointmentsResponse> {
  const base = {
    deadline: EINVOICE_APPOINTMENT_DEADLINE,
    generatedAt: now.toISOString(),
  };
  if (accessibleIds && accessibleIds.length === 0) return { ...base, rows: [] };

  // 1. The companies in scope. A platform admin without a firm sees all client companies.
  const scope =
    accessibleIds === null
      ? and(eq(companies.companyType, "client"), isNull(companies.deletedAt))
      : and(inArray(companies.id, accessibleIds), isNull(companies.deletedAt));
  const rows = await db.select().from(companies).where(scope);
  if (rows.length === 0) return { ...base, rows: [] };
  const ids = rows.map((c) => c.id);
  const since = twelveMonthsBefore(now);

  const [states, subs, counters, invoiceCounts, billCounts] = await Promise.all([
    firmEInvoicingStates(ids),
    db
      .selectDistinctOn([subscriptions.companyId], {
        companyId: subscriptions.companyId,
        planId: subscriptions.planId,
      })
      .from(subscriptions)
      .where(inArray(subscriptions.companyId, ids))
      .orderBy(subscriptions.companyId, desc(subscriptions.createdAt)),
    db
      .select({
        companyId: usageCounters.companyId,
        period: usageCounters.period,
        metric: usageCounters.metric,
        count: usageCounters.count,
      })
      .from(usageCounters)
      .where(
        and(
          inArray(usageCounters.companyId, ids),
          or(
            eq(usageCounters.period, ANCHOR_PERIOD),
            and(
              eq(usageCounters.metric, "documents"),
              sql`${usageCounters.period} LIKE ${`${YEAR_PERIOD_PREFIX}%`}`
            )
          )
        )
      ),
    db
      .select({ companyId: invoices.companyId, n: count() })
      .from(invoices)
      .where(
        and(
          inArray(invoices.companyId, ids),
          notInArray(invoices.status, NOT_ISSUED_INVOICE),
          gte(invoices.date, since)
        )
      )
      .groupBy(invoices.companyId),
    db
      .select({ companyId: vendorBills.companyId, n: count() })
      .from(vendorBills)
      .where(
        and(
          inArray(vendorBills.companyId, ids),
          notInArray(vendorBills.status, NOT_RECEIVED_BILL),
          gte(vendorBills.billDate, since)
        )
      )
      .groupBy(vendorBills.companyId),
  ]);

  const hasPackage = new Set(
    subs.filter((s) => s.planId === EINVOICE_PLAN_ID).map((s) => s.companyId)
  );
  // Anchor day (earliest stored) and documents counted per subscription year, per company.
  const anchors = new Map<string, string>();
  const docsByYear = new Map<string, Map<number, number>>();
  for (const c of counters) {
    if (c.period === ANCHOR_PERIOD) {
      const current = anchors.get(c.companyId);
      if (!current || c.metric < current) anchors.set(c.companyId, c.metric);
    } else {
      const year = Number(c.period.slice(YEAR_PERIOD_PREFIX.length));
      if (!Number.isInteger(year)) continue;
      const byYear = docsByYear.get(c.companyId) ?? new Map<number, number>();
      byYear.set(year, Number(c.count));
      docsByYear.set(c.companyId, byYear);
    }
  }
  const invoicesBy = new Map(invoiceCounts.map((r) => [r.companyId, Number(r.n)]));
  const billsBy = new Map(billCounts.map((r) => [r.companyId, Number(r.n)]));

  const result: EInvoiceAppointmentRow[] = rows.map((company) => {
    const entry = states.get(company.id);
    const module = providerModule(company.einvoicePartner);
    let docs: number | null = null;
    if (hasPackage.has(company.id)) {
      const anchor = anchors.get(company.id);
      docs = anchor
        ? (docsByYear.get(company.id)?.get(subscriptionYearIndex(anchor, now)) ?? 0)
        : 0;
    }

    return {
      companyId: company.id,
      name: company.name,
      hasVatTrn: Boolean(company.trnVatNumber?.trim()),
      identityMissingCount: entry?.missing ?? 0,
      partner: company.einvoicePartner ?? null,
      partnerName: company.einvoicePartner
        ? (module?.displayName ?? company.einvoicePartner)
        : null,
      state: entry?.state ?? "partner_not_chosen",
      invoices12m: invoicesBy.get(company.id) ?? 0,
      bills12m: billsBy.get(company.id) ?? 0,
      einvoiceDocsThisYear: docs,
    };
  });

  result.sort((a, b) => compareAppointmentRows(a, b));
  return { ...base, rows: result };
}
