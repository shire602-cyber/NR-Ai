import { vatFilingOutstandingFilter } from "../tax/vat-filing-filter";
import type { Request, Response } from "express";
import { Router } from "express";
import type { Express } from "express";
import { z } from "zod";

import { authMiddleware } from "../middleware/auth";
import {
  firmContextOf,
  getAccessibleCompanyIds,
  requireFirmAccess,
  requireFirmPermission,
  requireNrFirm,
} from "../middleware/rbac";
import {
  accessibleClientCondition,
  canAccessFirmClient,
  firmClientCondition,
  unlinkedCustomerCondition,
  listFirmMembers,
  type FirmContext,
} from "../services/firm/scope";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { db } from "../db";
import {
  companies,
  users,
  invoices,
  vatReturns,
  engagements,
  serviceInvoices,
  firmStaffAssignments,
  firmLeads,
  companyUsers,
  firmMembers,
  receipts,
} from "../../shared/schema";
import {
  eq,
  and,
  count,
  sum,
  max,
  desc,
  inArray,
  isNull,
  isNotNull,
  ne,
  not,
  or,
  gte,
  lt,
  sql,
  notInArray,
  type SQL,
} from "drizzle-orm";
import { createLogger } from "../config/logger";
import { uaeOverdueCutoff } from "../utils/date";
import { firmReceivablesAed } from "../services/firm/receivables.service";

const logger = createLogger("firm-analytics-routes");

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getClientWhereClause(accessibleIds: string[] | null): SQL {
  if (accessibleIds === null) return eq(companies.companyType, "client");
  if (accessibleIds.length === 0) return sql`false`;
  // Accessible ids are already scoped to the caller's firm (R15-12) and may
  // include linked organisations that are not company_type 'client'.
  return inArray(companies.id, accessibleIds);
}

/**
 * SQL predicate on `users`: the user belongs to at least one platform customer company (one that
 * is not any firm's client; unlinkedCustomerCondition). This is NR's SaaS prospect pool. Owners
 * of another firm's client companies are not in it.
 */
function platformCustomerUser(): SQL {
  return sql`exists (${db
    .select({ one: sql`1` })
    .from(companyUsers)
    .innerJoin(companies, eq(companies.id, companyUsers.companyId))
    .where(and(eq(companyUsers.userId, users.id), unlinkedCustomerCondition()))})`;
}

/**
 * SQL predicate on `users`: the user is a lead the caller's firm may see. That is a member of the
 * firm's roster, a member of one of the firm's clients, or (NR only) NR staff or a platform SaaS
 * customer, the pool the NR-only saas-prospects feed lists. Anyone else is another tenant's user and
 * their name and email must not be looked up here.
 */
function leadUserVisibleToFirm(ctx: Pick<FirmContext, "firmId" | "isNr">): SQL {
  const onRoster = sql`exists (${db
    .select({ one: sql`1` })
    .from(firmMembers)
    .where(and(eq(firmMembers.firmId, ctx.firmId), eq(firmMembers.userId, users.id)))})`;
  const onClient = sql`exists (${db
    .select({ one: sql`1` })
    .from(companyUsers)
    .innerJoin(companies, eq(companies.id, companyUsers.companyId))
    .where(and(eq(companyUsers.userId, users.id), firmClientCondition(ctx.firmId, ctx.isNr)))})`;
  const parts: SQL[] = [onRoster, onClient];
  if (ctx.isNr) {
    // NR's own legacy staff (users.firm_role) and the platform SaaS prospect pool, minus anyone
    // who sits on another firm's roster.
    const onOtherRoster = sql`exists (${db
      .select({ one: sql`1` })
      .from(firmMembers)
      .where(and(ne(firmMembers.firmId, ctx.firmId), eq(firmMembers.userId, users.id)))})`;
    parts.push(isNotNull(users.firmRole), and(platformCustomerUser(), not(onOtherRoster)) as SQL);
  }
  return or(...parts) as SQL;
}

// ─── Zod schemas ─────────────────────────────────────────────────────────────

const createLeadSchema = z.object({
  userId: z.string().guid(),
  companyId: z.string().guid().optional(),
  stage: z.enum(["prospect", "contacted", "interested", "converted", "lost"]).default("prospect"),
  source: z.enum(["saas_signup", "referral", "manual", "website"]).default("manual"),
  notes: z.string().optional(),
  score: z.number().int().min(0).max(100).default(50),
});

const updateLeadSchema = z.object({
  stage: z.enum(["prospect", "contacted", "interested", "converted", "lost"]).optional(),
  source: z.enum(["saas_signup", "referral", "manual", "website"]).optional(),
  notes: z.string().nullable().optional(),
  score: z.number().int().min(0).max(100).optional(),
  companyId: z.string().guid().nullable().optional(),
});

// ─── Route registration ───────────────────────────────────────────────────────

export function registerFirmAnalyticsRoutes(app: Express): void {
  const router = Router();

  // Scope auth + firm-role guards to /firm/* so this router (mounted at /api)
  // does not short-circuit unrelated /api requests like /api/health.
  router.use("/firm", authMiddleware);
  // Multi-firm (R15-12): analytics and leads are scoped to the caller's firm.
  router.use("/firm", requireFirmAccess());

  // ─── GET /api/firm/analytics/revenue ──────────────────────────────────────
  router.get(
    "/firm/analytics/revenue",
    asyncHandler(async (req: Request, res: Response) => {
      const { id: userId, firmRole } = req.user!;
      const accessibleIds = await getAccessibleCompanyIds(
        userId,
        firmRole ?? "",
        req.user?.isAdmin === true
      );
      const whereClause = getClientWhereClause(accessibleIds);

      // Total MRR: sum of active engagement monthly fees
      const mrrRows = await db
        .select({ totalMrr: sum(engagements.monthlyFee) })
        .from(engagements)
        .innerJoin(companies, eq(companies.id, engagements.companyId))
        .where(and(eq(engagements.status, "active"), whereClause));
      const mrrRow = mrrRows[0];

      // Revenue by client (top 10)
      const revenueByClient = await db
        .select({
          companyId: serviceInvoices.companyId,
          companyName: companies.name,
          totalRevenue: sum(serviceInvoices.total),
        })
        .from(serviceInvoices)
        .innerJoin(companies, eq(companies.id, serviceInvoices.companyId))
        .where(and(eq(serviceInvoices.status, "paid"), whereClause))
        .groupBy(serviceInvoices.companyId, companies.name)
        .orderBy(desc(sum(serviceInvoices.total)))
        .limit(10);

      // Total clients
      const clientCountRows = await db.select({ cnt: count() }).from(companies).where(whereClause);
      const clientCount = Number(clientCountRows[0]?.cnt ?? 0);

      // Total paid revenue over every accessible client. The top-10 list above is capped, so the
      // average must not be built from it (T-228).
      const totalRevenueRows = await db
        .select({ rev: sum(serviceInvoices.total) })
        .from(serviceInvoices)
        .innerJoin(companies, eq(companies.id, serviceInvoices.companyId))
        .where(and(eq(serviceInvoices.status, "paid"), whereClause));
      const totalRevenue = Number(totalRevenueRows[0]?.rev ?? 0);
      const avgRevenuePerClient = clientCount > 0 ? totalRevenue / clientCount : 0;

      // Month-over-month growth
      const now = new Date();
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

      const currentMonthRows = await db
        .select({ rev: sum(serviceInvoices.total) })
        .from(serviceInvoices)
        .innerJoin(companies, eq(companies.id, serviceInvoices.companyId))
        .where(
          and(
            eq(serviceInvoices.status, "paid"),
            gte(serviceInvoices.paidAt, thirtyDaysAgo),
            whereClause
          )
        );

      const priorMonthRows = await db
        .select({ rev: sum(serviceInvoices.total) })
        .from(serviceInvoices)
        .innerJoin(companies, eq(companies.id, serviceInvoices.companyId))
        .where(
          and(
            eq(serviceInvoices.status, "paid"),
            gte(serviceInvoices.paidAt, sixtyDaysAgo),
            lt(serviceInvoices.paidAt, thirtyDaysAgo),
            whereClause
          )
        );

      const currentRev = Number(currentMonthRows[0]?.rev ?? 0);
      const priorRev = Number(priorMonthRows[0]?.rev ?? 0);
      const revenueGrowthPercent =
        priorRev > 0 ? Math.round(((currentRev - priorRev) / priorRev) * 100) : 0;

      res.json({
        totalMRR: Number(mrrRow?.totalMrr ?? 0),
        revenueByClient: revenueByClient.map(
          (r: { companyId: string; companyName: string; totalRevenue: string | null }) => ({
            companyId: r.companyId,
            companyName: r.companyName,
            totalRevenue: Number(r.totalRevenue ?? 0),
          })
        ),
        revenueGrowthPercent,
        avgRevenuePerClient: Math.round(avgRevenuePerClient),
      });
    })
  );

  // ─── GET /api/firm/analytics/utilization ─────────────────────────────────
  router.get(
    "/firm/analytics/utilization",
    asyncHandler(async (req: Request, res: Response) => {
      const { id: userId, firmRole } = req.user!;
      const accessibleIds = await getAccessibleCompanyIds(
        userId,
        firmRole ?? "",
        req.user?.isAdmin === true
      );

      // Staff count: the caller's firm only (R15-03 staff definition).
      const ctx = firmContextOf(res);
      const members = await listFirmMembers(ctx.firmId, ctx.isNr);
      const staffCount = members.length;

      // Client count
      const whereClause = getClientWhereClause(accessibleIds);
      const clientRows = await db.select({ cnt: count() }).from(companies).where(whereClause);
      const clientCount = Number(clientRows[0]?.cnt ?? 0);

      // Per-admin assignment distribution
      const perAdminCounts = await db
        .select({
          userId: firmStaffAssignments.userId,
          clientCount: count(firmStaffAssignments.companyId),
        })
        .from(firmStaffAssignments)
        .where(
          and(
            members.length
              ? inArray(
                  firmStaffAssignments.userId,
                  members.map((m) => m.userId)
                )
              : sql`false`,
            accessibleIds === null
              ? undefined
              : accessibleIds.length
                ? inArray(firmStaffAssignments.companyId, accessibleIds)
                : sql`false`
          )
        )
        .groupBy(firmStaffAssignments.userId);

      const avgClientsPerAdmin =
        perAdminCounts.length > 0
          ? Math.round(
              perAdminCounts.reduce(
                (s: number, r: { clientCount: number }) => s + Number(r.clientCount),
                0
              ) / perAdminCounts.length
            )
          : 0;

      res.json({
        staffCount,
        clientsPerStaff: staffCount > 0 ? Math.round(clientCount / staffCount) : 0,
        avgClientsPerAdmin,
        totalClients: clientCount,
      });
    })
  );

  // ─── GET /api/firm/analytics/client-health-summary ───────────────────────
  router.get(
    "/firm/analytics/client-health-summary",
    asyncHandler(async (req: Request, res: Response) => {
      const { id: userId, firmRole } = req.user!;
      const accessibleIds = await getAccessibleCompanyIds(
        userId,
        firmRole ?? "",
        req.user?.isAdmin === true
      );
      const whereClause = getClientWhereClause(accessibleIds);

      const clientList = await db.select({ id: companies.id }).from(companies).where(whereClause);

      const clientIds = clientList.map((c: { id: string }) => c.id);

      if (clientIds.length === 0) {
        return res.json({
          healthDistribution: { healthy: 0, attention: 0, critical: 0 },
          topIssues: [],
        });
      }

      const overdueCutoff = uaeOverdueCutoff();

      type InvRow = { companyId: string; cnt: number };
      type VatRow = { companyId: string; cnt: number };

      // Overdue invoices: the settlement rule (paid, credited and voided invoices are not open;
      // a missing due date is invoice date + 30), shared with the firm A/R screens.
      const receivables = await firmReceivablesAed(clientIds);
      const overdueInvoices: InvRow[] = [...receivables.values()]
        .filter((r) => r.overdueCount > 0)
        .map((r) => ({ companyId: r.companyId, cnt: r.overdueCount }));

      const overdueVat: VatRow[] = (await db
        .select({
          companyId: vatReturns.companyId,
          cnt: count(),
        })
        .from(vatReturns)
        .where(
          and(
            inArray(vatReturns.companyId, clientIds),
            vatFilingOutstandingFilter,
            lt(vatReturns.dueDate, overdueCutoff)
          )
        )
        .groupBy(vatReturns.companyId)) as VatRow[];

      const overdueInvoiceMap = new Map<string, InvRow>(
        overdueInvoices.map((r: InvRow) => [r.companyId, r])
      );
      const overdueVatMap = new Map<string, VatRow>(
        overdueVat.map((r: VatRow) => [r.companyId, r])
      );

      let healthy = 0;
      let attention = 0;
      let critical = 0;

      for (const client of clientList) {
        const invRow = overdueInvoiceMap.get(client.id);
        const vatRow = overdueVatMap.get(client.id);
        const overdueInvCount = Number(invRow?.cnt ?? 0);
        const overdueVatCount = Number(vatRow?.cnt ?? 0);

        if (overdueVatCount > 0 || overdueInvCount >= 2) {
          critical++;
        } else if (overdueInvCount === 1) {
          attention++;
        } else {
          healthy++;
        }
      }

      const topIssues: { type: string; count: number; affectedClients: number }[] = [];

      const totalOverdueInvoiceClients = overdueInvoices.filter(
        (r: InvRow) => Number(r.cnt) > 0
      ).length;
      const totalOverdueVatClients = overdueVat.filter((r: VatRow) => Number(r.cnt) > 0).length;

      if (totalOverdueInvoiceClients > 0) {
        topIssues.push({
          type: "overdue_invoices",
          count: overdueInvoices.reduce((s: number, r: InvRow) => s + Number(r.cnt), 0),
          affectedClients: totalOverdueInvoiceClients,
        });
      }
      if (totalOverdueVatClients > 0) {
        topIssues.push({
          type: "overdue_vat",
          count: overdueVat.reduce((s: number, r: VatRow) => s + Number(r.cnt), 0),
          affectedClients: totalOverdueVatClients,
        });
      }

      res.json({
        healthDistribution: { healthy, attention, critical },
        topIssues,
      });
    })
  );

  // ─── GET /api/firm/pipeline ───────────────────────────────────────────────
  router.get(
    "/firm/pipeline",
    asyncHandler(async (_req: Request, res: Response) => {
      const leads = await db
        .select({
          id: firmLeads.id,
          userId: firmLeads.userId,
          companyId: firmLeads.companyId,
          stage: firmLeads.stage,
          source: firmLeads.source,
          notes: firmLeads.notes,
          score: firmLeads.score,
          convertedAt: firmLeads.convertedAt,
          createdAt: firmLeads.createdAt,
          updatedAt: firmLeads.updatedAt,
          userEmail: users.email,
          userName: users.name,
          companyName: companies.name,
        })
        .from(firmLeads)
        .leftJoin(
          users,
          and(eq(users.id, firmLeads.userId), leadUserVisibleToFirm(firmContextOf(res)))
        )
        .leftJoin(companies, eq(companies.id, firmLeads.companyId))
        .where(
          and(
            eq(firmLeads.firmId, firmContextOf(res).firmId),
            // A lead naming a client is visible only with access to that client.
            or(
              isNull(firmLeads.companyId),
              inArray(
                firmLeads.companyId,
                db
                  .select({ id: companies.id })
                  .from(companies)
                  .where(accessibleClientCondition(firmContextOf(res)))
              )
            )
          )
        )
        .orderBy(desc(firmLeads.updatedAt));

      type LeadRow = (typeof leads)[0];
      const stages = ["prospect", "contacted", "interested", "converted", "lost"] as const;
      type Stage = (typeof stages)[number];

      const byStage: Record<Stage, LeadRow[]> = {
        prospect: [],
        contacted: [],
        interested: [],
        converted: [],
        lost: [],
      };
      for (const lead of leads) {
        const s = lead.stage as Stage;
        if (byStage[s]) byStage[s].push(lead);
      }

      const converted = byStage.converted.length;
      const lost = byStage.lost.length;
      const conversionRate =
        converted + lost > 0 ? Math.round((converted / (converted + lost)) * 100) : 0;

      const convertedLeads = leads.filter((l: LeadRow) => l.stage === "converted" && l.convertedAt);
      const avgDaysToConvert =
        convertedLeads.length > 0
          ? Math.round(
              convertedLeads.reduce((s: number, l: LeadRow) => {
                const days =
                  (new Date(l.convertedAt!).getTime() - new Date(l.createdAt).getTime()) /
                  (1000 * 60 * 60 * 24);
                return s + days;
              }, 0) / convertedLeads.length
            )
          : null;

      res.json({
        leads,
        byStage,
        stageCounts: Object.fromEntries(stages.map((s: Stage) => [s, byStage[s].length])),
        conversionRate,
        avgDaysToConvert,
        totalLeads: leads.length,
      });
    })
  );

  // ─── GET /api/firm/pipeline/leads ────────────────────────────────────────
  router.get(
    "/firm/pipeline/leads",
    asyncHandler(async (_req: Request, res: Response) => {
      const leads = await db
        .select({
          id: firmLeads.id,
          userId: firmLeads.userId,
          companyId: firmLeads.companyId,
          stage: firmLeads.stage,
          source: firmLeads.source,
          notes: firmLeads.notes,
          score: firmLeads.score,
          convertedAt: firmLeads.convertedAt,
          createdAt: firmLeads.createdAt,
          updatedAt: firmLeads.updatedAt,
          userEmail: users.email,
          userName: users.name,
          companyName: companies.name,
        })
        .from(firmLeads)
        .leftJoin(
          users,
          and(eq(users.id, firmLeads.userId), leadUserVisibleToFirm(firmContextOf(res)))
        )
        .leftJoin(companies, eq(companies.id, firmLeads.companyId))
        .where(
          and(
            eq(firmLeads.firmId, firmContextOf(res).firmId),
            // A lead naming a client is visible only with access to that client.
            or(
              isNull(firmLeads.companyId),
              inArray(
                firmLeads.companyId,
                db
                  .select({ id: companies.id })
                  .from(companies)
                  .where(accessibleClientCondition(firmContextOf(res)))
              )
            )
          )
        )
        .orderBy(desc(firmLeads.updatedAt));

      res.json(leads);
    })
  );

  // ─── POST /api/firm/pipeline/leads ───────────────────────────────────────
  router.post(
    "/firm/pipeline/leads",
    requireFirmPermission("firm.leads.manage"),
    strictBody(createLeadSchema, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<z.output<typeof createLeadSchema>>(req);

      if (body.companyId && !(await canAccessFirmClient(firmContextOf(res), body.companyId))) {
        return res.status(404).json({ message: "Client not found", code: "CLIENT_NOT_FOUND" });
      }

      const [visibleUser] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, body.userId), leadUserVisibleToFirm(firmContextOf(res))))
        .limit(1);
      if (!visibleUser) {
        return res.status(404).json({ message: "User not found", code: "USER_NOT_FOUND" });
      }

      const [lead] = await db
        .insert(firmLeads)
        .values({
          firmId: firmContextOf(res).firmId,
          userId: body.userId,
          companyId: body.companyId ?? null,
          stage: body.stage,
          source: body.source,
          notes: body.notes ?? null,
          score: body.score,
        })
        .returning();

      res.status(201).json(lead);
    })
  );

  // ─── PUT /api/firm/pipeline/leads/:id ────────────────────────────────────
  router.put(
    "/firm/pipeline/leads/:id",
    requireFirmPermission("firm.leads.manage"),
    strictBody(updateLeadSchema, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const { id } = req.params;
      if (!z.string().guid().safeParse(id).success) {
        return res.status(400).json({ message: "Invalid lead id", code: "INVALID_ID" });
      }
      const body = parsedBody<z.output<typeof updateLeadSchema>>(req);

      if (body.companyId && !(await canAccessFirmClient(firmContextOf(res), body.companyId))) {
        return res.status(404).json({ message: "Client not found", code: "CLIENT_NOT_FOUND" });
      }

      const updateData: Record<string, unknown> = {
        ...body,
        updatedAt: new Date(),
      };

      if (body.stage === "converted") {
        updateData.convertedAt = new Date();
      }

      const [updated] = await db
        .update(firmLeads)
        .set(updateData as Partial<typeof firmLeads.$inferInsert>)
        .where(and(eq(firmLeads.id, id), eq(firmLeads.firmId, firmContextOf(res).firmId)))
        .returning();

      if (!updated) return res.status(404).json({ message: "Lead not found" });
      res.json(updated);
    })
  );

  // ─── DELETE /api/firm/pipeline/leads/:id ─────────────────────────────────
  router.delete(
    "/firm/pipeline/leads/:id",
    requireFirmPermission("firm.leads.manage"),
    asyncHandler(async (req: Request, res: Response) => {
      const { id } = req.params;
      if (!z.string().guid().safeParse(id).success) {
        return res.status(400).json({ message: "Invalid lead id", code: "INVALID_ID" });
      }
      const [deleted] = await db
        .delete(firmLeads)
        .where(and(eq(firmLeads.id, id), eq(firmLeads.firmId, firmContextOf(res).firmId)))
        .returning({ id: firmLeads.id });

      if (!deleted) return res.status(404).json({ message: "Lead not found" });
      res.json({ message: "Lead deleted", id: deleted.id });
    })
  );

  // ─── GET /api/firm/pipeline/saas-prospects ───────────────────────────────
  router.get(
    "/firm/pipeline/saas-prospects",
    // Platform SaaS customers are NR's prospects only; other firms never see them.
    requireNrFirm(),
    asyncHandler(async (_req: Request, res: Response) => {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      const existingLeadRows = await db.select({ userId: firmLeads.userId }).from(firmLeads);
      const existingLeadUserIds = existingLeadRows.map((r: { userId: string }) => r.userId);

      const prospects = await db
        .select({
          userId: users.id,
          email: users.email,
          name: users.name,
          lastLogin: users.lastLoginAt,
          createdAt: users.createdAt,
          companyCount: count(companies.id),
        })
        .from(users)
        .innerJoin(companyUsers, eq(companyUsers.userId, users.id))
        .innerJoin(
          companies,
          and(eq(companies.id, companyUsers.companyId), unlinkedCustomerCondition())
        )
        .where(
          and(
            eq(users.userType, "customer"),
            isNull(users.firmRole),
            existingLeadUserIds.length > 0 ? notInArray(users.id, existingLeadUserIds) : sql`true`
          )
        )
        .groupBy(users.id, users.email, users.name, users.lastLoginAt, users.createdAt)
        .having(sql`count(${companies.id}) >= 1`);

      type ProspectRow = (typeof prospects)[0];

      const enriched = await Promise.all(
        prospects.map(async (p: ProspectRow) => {
          const companyRows = await db
            .select({ id: companyUsers.companyId })
            .from(companyUsers)
            .innerJoin(companies, eq(companies.id, companyUsers.companyId))
            .where(and(eq(companyUsers.userId, p.userId), unlinkedCustomerCondition()));
          const companyIds = companyRows.map((r: { id: string }) => r.id);

          let transactionCount = 0;
          let lastActive: Date | null = p.lastLogin ?? p.createdAt;

          if (companyIds.length > 0) {
            const invRows = await db
              .select({ cnt: count() })
              .from(invoices)
              .where(inArray(invoices.companyId, companyIds));

            const recRows = await db
              .select({ cnt: count() })
              .from(receipts)
              .where(inArray(receipts.companyId, companyIds));

            transactionCount = Number(invRows[0]?.cnt ?? 0) + Number(recRows[0]?.cnt ?? 0);

            const lastInvRows = await db
              .select({ d: max(invoices.createdAt) })
              .from(invoices)
              .where(inArray(invoices.companyId, companyIds));

            const lastRecRows = await db
              .select({ d: max(receipts.createdAt) })
              .from(receipts)
              .where(inArray(receipts.companyId, companyIds));

            const dates = [lastInvRows[0]?.d, lastRecRows[0]?.d, p.lastLogin].filter(
              (d): d is Date => d instanceof Date
            );
            if (dates.length > 0) {
              lastActive = dates.reduce((a: Date, b: Date) => (a > b ? a : b));
            }
          }

          const isRecentlyActive = lastActive && lastActive >= thirtyDaysAgo;
          if (transactionCount < 30 || !isRecentlyActive) return null;

          const suggestedScore = Math.min(100, Math.round((transactionCount / 200) * 100));

          return {
            userId: p.userId,
            email: p.email,
            name: p.name,
            companyCount: Number(p.companyCount),
            transactionCount,
            lastActive,
            suggestedScore,
          };
        })
      );

      res.json(enriched.filter((p): p is NonNullable<typeof p> => p !== null));
    })
  );

  app.use("/api", router);
  logger.info("Firm analytics routes registered");
}
