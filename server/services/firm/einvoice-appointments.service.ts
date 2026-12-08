/**
 * The firm's e-invoicing appointment tracker (one row per client company).
 *
 * Read-only and set-based: a fixed handful of queries however many clients the caller sees
 * (companies, approver links, appointment audit evidence, legal entities, subscriptions and
 * usage counters, invoice and bill counts). Nothing here loads journal lines, writes anything or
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
  einvoiceApproverLinks,
  einvoiceLegalEntities,
  invoices,
  subscriptions,
  usageCounters,
  vendorBills,
  type Company,
  type EInvoiceApproverLink,
} from "../../../shared/schema";
import { EINVOICE_PLAN_ID } from "../../../shared/plans";
import { missingSellerFields } from "../../../shared/validators/einvoice-identity";
import {
  EINVOICE_APPOINTMENT_DEADLINE,
  compareAppointmentRows,
  deriveAppointmentStage,
  type ApproverLinkSummaryState,
  type EInvoiceAppointmentRow,
  type EInvoiceAppointmentsResponse,
  type PartnerEntityStatus,
} from "../../../shared/firm-einvoice-appointments";
import { appointmentEvidence, hasAppointmentEvidence } from "../einvoice/appointment-scope";
import { scopedApproverState } from "../einvoice/identity";
import { currentOnboardingEntity } from "../einvoice/legal-entities";
import { providerModule } from "../einvoice/providers/registry";
import { subscriptionYearIndex } from "../billing/einvoice-allowance";

/** Invoice statuses that do not count as issued (invoices.status). */
const NOT_ISSUED_INVOICE = ["draft", "void"];
/** Bill statuses that do not count as received (vendor_bills.status). */
const NOT_RECEIVED_BILL = ["draft", "rejected", "void"];

const ANCHOR_PERIOD = "einv-anchor";
const YEAR_PERIOD_PREFIX = "einv-y";

function iso(value: Date | string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

/** The link that best describes the company: an open one, else a done one, else an expired one. */
function summariseLinks(
  company: Company,
  links: EInvoiceApproverLink[],
  approvals: Set<string>
): { state: ApproverLinkSummaryState; expiresAt: string | null; completedAt: string | null } {
  let open: EInvoiceApproverLink | undefined;
  let done: EInvoiceApproverLink | undefined;
  let expired: EInvoiceApproverLink | undefined;
  for (const link of links) {
    // A revoked link, or one that no longer matches the company's partner and taxpayer, is
    // withdrawn: the approver cannot use it, so it does not count as sent.
    const state = scopedApproverState(link, company, approvals);
    if (state === "active" && (!open || link.createdAt > open.createdAt)) open = link;
    else if (state === "completed" && (!done || link.completedAt! > done.completedAt!)) done = link;
    else if (state === "expired" && (!expired || link.expiresAt > expired.expiresAt))
      expired = link;
  }
  if (done) return { state: "done", expiresAt: null, completedAt: iso(done.completedAt) };
  if (open) return { state: "active", expiresAt: iso(open.expiresAt), completedAt: null };
  if (expired) return { state: "expired", expiresAt: iso(expired.expiresAt), completedAt: null };
  return { state: "none", expiresAt: null, completedAt: null };
}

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

  const [links, approvals, entities, subs, counters, invoiceCounts, billCounts] = await Promise.all(
    [
      db.select().from(einvoiceApproverLinks).where(inArray(einvoiceApproverLinks.companyId, ids)),
      appointmentEvidence(ids),
      db.select().from(einvoiceLegalEntities).where(inArray(einvoiceLegalEntities.companyId, ids)),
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
    ]
  );

  const linksByCompany = new Map<string, EInvoiceApproverLink[]>();
  for (const link of links) {
    const list = linksByCompany.get(link.companyId) ?? [];
    list.push(link);
    linksByCompany.set(link.companyId, list);
  }
  const entitiesByCompany = new Map<string, (typeof entities)[number][]>();
  for (const entity of entities) {
    const list = entitiesByCompany.get(entity.companyId) ?? [];
    list.push(entity);
    entitiesByCompany.set(entity.companyId, list);
  }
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
    const missing = missingSellerFields(company);
    const link = summariseLinks(company, linksByCompany.get(company.id) ?? [], approvals);

    // The partner's legal entity for this company, in the environment this deployment runs the
    // partner in (the same one the Settings card verifies against).
    const module = providerModule(company.einvoicePartner);
    const environment = module ? module.environment(process.env) : null;
    const entity =
      module && environment
        ? currentOnboardingEntity(
            company,
            (entitiesByCompany.get(company.id) ?? []).find(
              (e) => e.provider === module.id && e.environment === environment
            ),
            module.id,
            environment
          )
        : undefined;
    const partnerStatus = (entity?.status ?? null) as PartnerEntityStatus;
    const partnerVerified = partnerStatus === "active";

    const ownConfirmedAt = hasAppointmentEvidence(company, approvals)
      ? iso(company.einvoiceAppointmentConfirmedAt)
      : null;
    const clientConfirmedAt = ownConfirmedAt ?? link.completedAt;

    const stage = deriveAppointmentStage({
      partnerVerified,
      clientConfirmed: Boolean(clientConfirmedAt),
      linkState: link.state,
      partnerOnboarding: partnerStatus === "reserved" || partnerStatus === "pending",
      identityComplete: missing.length === 0,
    });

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
      identityComplete: missing.length === 0,
      identityMissing: missing,
      partner: company.einvoicePartner ?? null,
      partnerName: company.einvoicePartner
        ? (module?.displayName ?? company.einvoicePartner)
        : null,
      linkState: link.state,
      linkExpiresAt: link.expiresAt,
      clientConfirmedAt,
      partnerStatus,
      partnerVerifiedAt: partnerVerified ? iso(entity?.activatedAt ?? entity?.lastSyncAt) : null,
      stage,
      invoices12m: invoicesBy.get(company.id) ?? 0,
      bills12m: billsBy.get(company.id) ?? 0,
      einvoiceDocsThisYear: docs,
    };
  });

  result.sort((a, b) => compareAppointmentRows(a, b));
  return { ...base, rows: result };
}
