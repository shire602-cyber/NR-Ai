/**
 * Admin Health Routes
 * ───────────────────
 * Provides health overview and deadline tracking endpoints
 * for the enhanced admin dashboard.
 */

import type { Request, Response } from "express";
import { Router } from "express";
import type { Express } from "express";

import { storage } from "../storage";
import { authMiddleware, adminMiddleware, optionalAuthUser } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { createLogger } from "../config/logger";
import { db, getPoolStats, pingDb, pool } from "../db";
import { max } from "drizzle-orm";
import { activeProviderName } from "../outbox/providers";
import { tokenEncryptionKeyConfigured } from "../services/secret-vault";
import { countJobFailuresLast24h } from "../platform/job-registry";
import {
  captureExceptionAndAlert,
  monitoringConfigured,
  monitoringDsnIgnored,
} from "../services/monitoring";
import { OPS_TEST_INCIDENT_MESSAGE } from "../services/ops-alerts";
import { buildLimiter } from "../middleware/rateLimit";
import { recordAudit } from "../services/audit.service";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import {
  emailTestSendBody,
  opsTestEventBody,
  type EmailTestSendBody,
  type OpsTestEventBody,
} from "../../shared/validators/admin";
import { enqueueEmail } from "../outbox/outbox";
import { ssoStatus } from "./auth.routes";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import * as schema from "../../shared/schema";
import { errorMessage } from "../errors";
import { isDueDayPast, uaeToday } from "../../shared/uae-date";
import { localDateSql, receivableOpenSql, receivableStatusSql } from "../reporting/settlement";

const logger = createLogger("admin-health-routes");

export function registerAdminHealthRoutes(app: Express): void {
  const router = Router();

  // Apply auth + admin middleware only to /admin/* paths (not all /api/*)
  router.use("/admin", authMiddleware);
  router.use("/admin", adminMiddleware);

  // =========================================
  // GET /api/admin/schema-health
  // Diffs the live database against the Drizzle schema (plus the raw-SQL
  // bill-pay tables). Surfaces tables/columns that exist in code but not in
  // the database — the recurring failure mode of baselined migration ledgers
  // where a migration is marked applied without ever running.
  // =========================================
  router.get(
    "/admin/schema-health",
    asyncHandler(async (_req: Request, res: Response) => {
      // Expected shape from the Drizzle schema definitions.
      const expected = new Map<string, Set<string>>();
      for (const exported of Object.values(schema)) {
        let cfg;
        try {
          cfg = getTableConfig(exported as PgTable);
        } catch {
          continue; // not a pgTable export (relation, enum, zod schema, ...)
        }
        const cols = new Set<string>(cfg.columns.map((c) => c.name));
        expected.set(cfg.name, cols);
      }
      // Raw-SQL tables managed outside Drizzle.
      expected.set(
        "vendor_bills",
        new Set(["id", "company_id", "reverse_charge", "retention_expires_at"])
      );
      expected.set("bill_line_items", new Set(["id", "bill_id", "reverse_charge"]));
      expected.set("bill_payments", new Set(["id", "bill_id", "retention_expires_at"]));
      expected.set(
        "invoice_number_sequences",
        new Set(["company_id", "doc_type", "year", "last_value"])
      );
      // Raw-SQL module tables (created by migrations, not in Drizzle).
      for (const t of [
        "fixed_assets",
        "depreciation_schedules",
        "employees",
        "payroll_runs",
        "payroll_items",
        "budget_plans",
        "budget_lines",
        "expense_claims",
        "expense_claim_items",
        "ai_company_rules",
        "ai_gl_queue",
      ]) {
        expected.set(t, new Set(["id"]));
      }

      const live = await pool.query(
        `SELECT table_name, column_name, is_nullable, column_default, data_type
         FROM information_schema.columns WHERE table_schema = 'public'`
      );
      const liveCols = new Map<
        string,
        Map<string, { nullable: boolean; hasDefault: boolean; type: string }>
      >();
      for (const row of live.rows) {
        if (!liveCols.has(row.table_name)) liveCols.set(row.table_name, new Map());
        liveCols.get(row.table_name)!.set(row.column_name, {
          nullable: row.is_nullable === "YES",
          hasDefault: row.column_default !== null,
          type: row.data_type,
        });
      }

      const missingTables: string[] = [];
      const missingColumns: Record<string, string[]> = {};
      // Live columns the code schema doesn't know about. A legacy NOT NULL
      // extra column without a default breaks every INSERT through the ORM —
      // the inverse failure mode of a missing column.
      const extraColumnsBlockingInserts: Record<string, string[]> = {};
      for (const [table, cols] of expected) {
        const liveSet = liveCols.get(table);
        if (!liveSet) {
          missingTables.push(table);
          continue;
        }
        const missing = [...cols].filter((c) => !liveSet.has(c));
        if (missing.length) missingColumns[table] = missing;
        const blockers = [...liveSet.entries()]
          .filter(([name, meta]) => !cols.has(name) && !meta.nullable && !meta.hasDefault)
          .map(([name, meta]) => `${name} (${meta.type})`);
        if (blockers.length) extraColumnsBlockingInserts[table] = blockers;
      }

      // Optional drill-down: full live column spec for one table.
      const tableParam = typeof _req.query.table === "string" ? _req.query.table : null;
      const tableDetail = tableParam
        ? [...(liveCols.get(tableParam) ?? new Map()).entries()].map(([name, meta]) => ({
            name,
            ...meta,
          }))
        : undefined;

      res.json({
        healthy:
          missingTables.length === 0 &&
          Object.keys(missingColumns).length === 0 &&
          Object.keys(extraColumnsBlockingInserts).length === 0,
        expectedTables: expected.size,
        liveTables: liveCols.size,
        missingTables: missingTables.sort(),
        missingColumns,
        extraColumnsBlockingInserts,
        ...(tableDetail ? { tableDetail: { table: tableParam, columns: tableDetail } } : {}),
      });
    })
  );

  // =========================================
  // GET /api/admin/clients/health-overview
  // Returns health status for all client companies
  // =========================================
  router.get(
    "/admin/clients/health-overview",
    asyncHandler(async (req: Request, res: Response) => {
      const companies = await storage.getAllCompanies();

      // Latest invoice created_at per company, aggregated in SQL (never load every invoice).
      const lastInvoiceRows = await db
        .select({ companyId: schema.invoices.companyId, last: max(schema.invoices.createdAt) })
        .from(schema.invoices)
        .groupBy(schema.invoices.companyId);
      const lastInvoiceAt = new Map<string, Date>();
      for (const r of lastInvoiceRows) if (r.last) lastInvoiceAt.set(r.companyId, new Date(r.last));

      const healthData = await Promise.all(
        companies.map(async (company) => {
          try {
            const complianceTasksList = await storage.getComplianceTasks(company.id);

            // Overdue invoices: Dubai due day before Dubai today with an open balance, by the
            // one settlement rule and the aging day basis (due date, else invoice date + 30).
            const now = new Date();
            const { rows: overdueRows } = await pool.query(
              `SELECT COUNT(*)::int AS n
                 FROM invoices i
                WHERE i.company_id = $1 AND ${receivableStatusSql("i")}
                  AND COALESCE(i.invoice_type, 'invoice') <> 'credit_note'
                  AND COALESCE(${localDateSql("i.due_date")}, ${localDateSql("i.date")} + 30) < $2::date
                  AND ${receivableOpenSql("i")} > 0`,
              [company.id, uaeToday(now)]
            );
            const overdueInvoiceCount = Number(overdueRows[0]?.n) || 0;

            // Count overdue compliance tasks
            const overdueTasks = complianceTasksList.filter((task) => {
              if (task.status === "completed" || task.status === "cancelled") return false;
              // Due dates are Dubai day-boundary instants: overdue only after the due day.
              return isDueDayPast(task.dueDate, now);
            });

            const totalOverdue = overdueInvoiceCount + overdueTasks.length;

            // Determine health status
            let status: "healthy" | "attention" | "critical";
            if (totalOverdue === 0) {
              status = "healthy";
            } else if (totalOverdue <= 3) {
              status = "attention";
            } else {
              status = "critical";
            }

            // Find last activity (most recent invoice or task update)
            const allDates: Date[] = [];
            const lastInvoice = lastInvoiceAt.get(company.id);
            if (lastInvoice) allDates.push(lastInvoice);
            complianceTasksList.forEach((task) => {
              if (task.createdAt) allDates.push(new Date(task.createdAt));
            });
            allDates.sort((a, b) => b.getTime() - a.getTime());
            const lastActivity = allDates.length > 0 ? allDates[0].toISOString() : null;

            // Find next deadline from compliance tasks
            const upcomingTasks = complianceTasksList
              .filter((task) => {
                if (task.status === "completed" || task.status === "cancelled") return false;
                // Due today is still upcoming: it drops out only after the Dubai due day.
                return !!task.dueDate && !isDueDayPast(task.dueDate, now);
              })
              .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());

            const nextDeadline =
              upcomingTasks.length > 0 ? new Date(upcomingTasks[0].dueDate).toISOString() : null;

            return {
              companyId: company.id,
              companyName: company.name,
              status,
              outstandingInvoices: overdueInvoiceCount,
              lastActivity,
              nextDeadline,
            };
          } catch (err: unknown) {
            logger.error(
              { companyId: company.id, error: errorMessage(err) },
              "Error computing health for company"
            );
            return {
              companyId: company.id,
              companyName: company.name,
              status: "attention" as const,
              outstandingInvoices: 0,
              lastActivity: null,
              nextDeadline: null,
            };
          }
        })
      );

      res.json(healthData);
    })
  );

  // =========================================
  // GET /api/admin/deadlines
  // Returns upcoming deadlines across all clients (next 90 days)
  // =========================================
  router.get(
    "/admin/deadlines",
    asyncHandler(async (req: Request, res: Response) => {
      const companies = await storage.getAllCompanies();
      const now = new Date();
      const ninetyDaysFromNow = new Date();
      ninetyDaysFromNow.setDate(ninetyDaysFromNow.getDate() + 90);

      const allDeadlines: Array<{
        clientName: string;
        companyId: string;
        deadlineType: string;
        dueDate: string;
        daysRemaining: number;
        status: string;
      }> = [];

      for (const company of companies) {
        try {
          // Get compliance tasks deadlines
          const tasks = await storage.getComplianceTasks(company.id);
          for (const task of tasks) {
            if (task.status === "completed" || task.status === "cancelled") continue;
            const dueDate = task.dueDate ? new Date(task.dueDate) : null;
            if (!dueDate) continue;
            if (dueDate > ninetyDaysFromNow) continue;

            const daysRemaining = Math.ceil(
              (dueDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
            );

            // Map category to deadline type label
            let deadlineType = "Other";
            switch (task.category) {
              case "vat_filing":
                deadlineType = "VAT Filing";
                break;
              case "corporate_tax":
                deadlineType = "Corporate Tax";
                break;
              case "document_upload":
                deadlineType = "Document Upload";
                break;
              case "payment":
                deadlineType = "Payment";
                break;
              case "review":
                deadlineType = "Review";
                break;
              default:
                deadlineType = task.category || "Other";
            }

            let status = task.status || "pending";
            if (daysRemaining < 0) status = "overdue";

            allDeadlines.push({
              clientName: company.name,
              companyId: company.id,
              deadlineType,
              dueDate: dueDate.toISOString(),
              daysRemaining,
              status,
            });
          }

          // Get VAT return deadlines
          const vatReturns = await storage.getVatReturnsByCompanyId(company.id);
          for (const vr of vatReturns) {
            if (vr.status === "filed" || vr.status === "submitted") continue;
            const dueDate = vr.dueDate ? new Date(vr.dueDate) : null;
            if (!dueDate) continue;
            if (dueDate > ninetyDaysFromNow) continue;

            const daysRemaining = Math.ceil(
              (dueDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
            );

            let status = vr.status || "draft";
            if (daysRemaining < 0) status = "overdue";

            allDeadlines.push({
              clientName: company.name,
              companyId: company.id,
              deadlineType: "VAT Filing",
              dueDate: dueDate.toISOString(),
              daysRemaining,
              status,
            });
          }
        } catch (err: unknown) {
          logger.error(
            { companyId: company.id, error: errorMessage(err) },
            "Error fetching deadlines for company"
          );
        }
      }

      // Sort by urgency (soonest first, overdue at top)
      allDeadlines.sort((a, b) => a.daysRemaining - b.daysRemaining);

      res.json(allDeadlines);
    })
  );

  // =========================================
  // GET /api/admin/auth/sso-status (R01-15)
  // OAuth provider configuration and the SAML capability (requires_external).
  // =========================================
  router.get(
    "/admin/auth/sso-status",
    asyncHandler(async (_req: Request, res: Response) => {
      res.json(ssoStatus());
    })
  );

  // =========================================
  // POST /api/admin/email/test-send (T-542)
  // One fixed plain message through the durable outbox, so a platform admin can prove the email
  // provider works without abusing forgot-password. 5 per hour per admin. The address and any
  // provider response text are never logged or audited.
  // =========================================
  router.post(
    "/admin/email/test-send",
    strictBody(emailTestSendBody),
    buildLimiter("admin-email-test-send", {
      windowMs: 60 * 60 * 1000,
      max: 5,
      message: "Too many test emails; try again later",
    }),
    asyncHandler(async (req: Request, res: Response) => {
      const { to } = parsedBody<EmailTestSendBody>(req);
      const text = "This is a test message from Ticked. Email delivery is working.";
      const row = await enqueueEmail({
        to,
        subject: "Ticked email test",
        html: `<p>${text}</p>`,
        text,
        category: "admin_test",
      });
      await recordAudit({
        userId: req.user!.id,
        action: "email.test_send",
        entityType: "email_outbox",
        entityId: row.id,
        req,
      });
      res.json({ outboxId: row.id, provider: activeProviderName() ?? "none" });
    })
  );

  // =========================================
  // POST /api/admin/monitoring/test-event (P08)
  // Controlled incident: proves an app error reaches the OPS_ALERT_EMAIL operators. 409 when the
  // alert path is not active, so a drill can never pass falsely. 3 drills per hour, counted only
  // when an alert is queued (inactive and capped answers do not burn it).
  // =========================================
  router.post(
    "/admin/monitoring/test-event",
    strictBody(opsTestEventBody),
    // Loose flood guard for the audit log; the real 3 per hour drill cap counts only queued drills.
    buildLimiter("admin-monitoring-test-event", {
      windowMs: 60 * 60 * 1000,
      max: 30,
      message: "Too many test incident requests; try again later",
    }),
    asyncHandler(async (req: Request, res: Response) => {
      const { note } = parsedBody<OpsTestEventBody>(req);
      const incident = new Error(OPS_TEST_INCIDENT_MESSAGE);
      incident.name = "OpsTestIncident";
      const outcome = await captureExceptionAndAlert(
        incident,
        { requestId: req.id, method: req.method, route: "/api/admin/monitoring/test-event" },
        { drill: true, test: true }
      );
      await recordAudit({
        userId: req.user!.id,
        action: "ops.test_incident",
        entityType: "monitoring",
        entityId: outcome.status === "queued" ? outcome.outboxIds[0] : null,
        req,
        extra: { outcome: outcome.status, note: note ?? null },
      });
      if (outcome.status === "queued") {
        res.status(202).json({
          status: "queued",
          outboxId: outcome.outboxIds[0],
          outboxIds: outcome.outboxIds,
        });
        return;
      }
      if (outcome.status === "inactive") {
        res.status(409).json({
          message:
            "The alert path is not active: set OPS_ALERT_EMAIL and configure an email provider (RESEND_API_KEY or SMTP_HOST)",
          code: "ALERT_PATH_INACTIVE",
          reason: outcome.reason,
        });
        return;
      }
      if (outcome.status === "throttled") {
        res.status(429).json({
          message: "The hourly test-incident cap was reached; no test alert was queued",
          code: "ALERT_RATE_CAPPED",
        });
        return;
      }
      res.status(500).json({
        message: "The test alert could not be queued; see the server log",
        code: "ALERT_NOT_QUEUED",
      });
    })
  );

  // Mount under /api
  app.use("/api", router);
}

/**
 * GET /health (R17-13). Anonymous callers (load balancers, uptime checks)
 * get only `{ status }`; node version, pid, memory and pool internals are
 * returned to authenticated platform admins only.
 */
export function createHealthHandler(environment: string) {
  return async (req: Request, res: Response): Promise<void> => {
    const ping = await pingDb();
    const status = ping.ok ? "ok" : "degraded";
    const code = ping.ok ? 200 : 503;
    const viewer = await optionalAuthUser(req).catch(() => null);
    if (!viewer?.isAdmin) {
      res.status(code).json({ status });
      return;
    }
    const mem = process.memoryUsage();
    // Outbox rows stuck without a provider (T-072). A failed count must not fail the health check.
    let blockedNoProvider: number | null = null;
    try {
      const r = await pool.query(
        "SELECT count(*)::int AS n FROM email_outbox WHERE status = 'blocked_no_provider'"
      );
      blockedNoProvider = Number(r.rows[0]?.n ?? 0);
    } catch {
      blockedNoProvider = null;
    }
    // Counts only (T-232). Dead and retrying are current row counts.
    let emailDead: number | null = null;
    let emailRetrying: number | null = null;
    try {
      const r = await pool.query(
        `SELECT count(*) FILTER (WHERE status = 'dead')::int AS dead,
                count(*) FILTER (WHERE status = 'retrying')::int AS retrying
           FROM email_outbox`
      );
      emailDead = Number(r.rows[0]?.dead ?? 0);
      emailRetrying = Number(r.rows[0]?.retrying ?? 0);
    } catch {
      emailDead = null;
      emailRetrying = null;
    }
    res.status(code).json({
      status,
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment,
      version: process.env.APP_VERSION || "1.0.0",
      node: process.version,
      pid: process.pid,
      memory: {
        rssMB: Math.round(mem.rss / 1024 / 1024),
        heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
      },
      checks: {
        database: ping.ok ? "ok" : "error",
        databaseLatencyMs: ping.latencyMs,
        databaseError: ping.error,
        pool: getPoolStats(),
        emailProvider: activeProviderName() ?? "none",
        emailBlockedNoProvider: blockedNoProvider,
        emailDead,
        emailRetrying,
        // In-memory per process (job state is not stored): failures in the last 24h since boot.
        jobsFailed: countJobFailuresLast24h(),
        tokenEncryptionKeyConfigured: tokenEncryptionKeyConfigured(),
        // "dedicated" = TOKEN_ENCRYPTION_KEY (32+ chars); "derived-fallback" = the vault key is
        // derived from SESSION_SECRET. Boot does not refuse (production may rely on the fallback).
        tokenEncryptionKey: tokenEncryptionKeyConfigured() ? "dedicated" : "derived-fallback",
        tokenEncryptionKeyWarning: tokenEncryptionKeyConfigured()
          ? undefined
          : "TOKEN_ENCRYPTION_KEY is not set (or shorter than 32 characters): the secret vault uses a key derived from SESSION_SECRET. Set a dedicated key before real data; see docs/release/DEPLOY-RUNBOOK.md.",
        // "email" = OPS_ALERT_EMAIL is set and a mail provider exists (P08).
        errorTracking: monitoringConfigured() ? "email" : "logs-only",
        errorTrackingNote: monitoringDsnIgnored()
          ? "A DSN is set but nothing consumes it; only OPS_ALERT_EMAIL forwards errors"
          : undefined,
      },
    });
  };
}
