/**
 * Growth (C2) internal routes: NR platform staff only.
 *
 *   GET  /api/internal/growth/activations?month=YYYY-MM          counts, drilldown, roll-forward
 *   GET  /api/internal/growth/companies/:companyId/classification
 *   POST /api/internal/growth/companies/:companyId/classification
 *   POST /api/internal/growth/companies/:companyId/corrections    reverse a counted activation
 *   POST /api/internal/growth/payments/offline                    confirmed offline NR payment
 *   POST /api/internal/growth/practice-agreements/payments        paid agreement, named companies
 *
 * C4 founder dashboard (API only):
 *   GET  /api/internal/growth/founder?from=&to=&plan=              plan vs actual per month
 *   GET  /api/internal/growth/founder.csv?from=&to=&plan=          same, CSV (formula-injection guarded)
 *   GET  /api/internal/growth/founder/drilldown?month=&metric=&channel=
 *   GET|POST /api/internal/growth/founder/snapshots                month-end snapshot revisions
 *   GET|POST /api/internal/growth/plan-versions                    immutable plan versions
 *   POST /api/internal/growth/plan-versions/seed-original-budget   idempotent seed load
 *   GET|POST /api/internal/growth/companies/:companyId/channel     channel attribution
 *
 * Gate: authMiddleware + adminMiddleware (platform admin, users.is_admin). Customer company roles
 * (even company owners) get 403; anonymous gets 401. The "internal" prefix is skipped by the
 * company-role policy because this module carries its own gate (admin only, no company role).
 */
import type { Express, Request, Response } from "express";
import { Router } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { companies } from "../../shared/schema";
import { adminMiddleware, authMiddleware } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { DomainError } from "../errors";
import {
  growthClassificationSchema,
  growthCorrectionSchema,
  growthOfflinePaymentSchema,
  growthPracticeAgreementSchema,
  growthEntityChannelSchema,
  growthPlanVersionSchema,
  growthSnapshotSchema,
  GROWTH_PLAN_LABELS,
  type GrowthEntityChannelInput,
  type GrowthPlanVersionInput,
  type GrowthSnapshotInput,
  type GrowthClassificationInput,
  type GrowthCorrectionInput,
  type GrowthOfflinePaymentInput,
  type GrowthPracticeAgreementInput,
} from "../../shared/validators/growth";
import { recordAudit } from "../services/audit.service";
import {
  computeRollForward,
  countMonthlyActivations,
  getCompanyClassification,
  listMonthlyActivations,
  setCompanyClassification,
} from "../services/growth/activation-ledger";
import {
  computeFounderView,
  createMonthSnapshot,
  createPlanVersion,
  drilldown,
  founderCsv,
  getEntityChannel,
  listMonthSnapshots,
  listPlanVersions,
  loadOriginalBudgetSeed,
  setEntityChannel,
} from "../services/growth/founder-dashboard";
import { CHANNEL_BUCKETS, DRILLDOWN_METRICS } from "../services/growth/founder-plan";
import {
  dubaiDateToInstant,
  recordAdminCorrection,
  recordOfflineNrPayment,
  recordPracticeAgreementPayment,
} from "../services/growth/payment-sources";

const monthQuerySchema = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) });
const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const founderQuerySchema = z.object({
  from: zMonth.default("2026-12"),
  to: zMonth.default("2027-11"),
  plan: z.enum(GROWTH_PLAN_LABELS).default("original_budget"),
});
const drilldownQuerySchema = z.object({
  month: zMonth,
  metric: z.enum(DRILLDOWN_METRICS),
  channel: z.enum(CHANNEL_BUCKETS).optional(),
});
const snapshotListQuerySchema = z.object({
  month: zMonth.optional(),
  includePayload: z.enum(["0", "1", "true", "false"]).optional(),
});
const companyParamsSchema = z.object({ companyId: z.string().uuid() });

/** Comma-separated list of growth sources currently flagged unavailable (counts then report "unavailable"). */
function unavailableSources(): string[] {
  return (process.env.GROWTH_UNAVAILABLE_SOURCES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function requireCompanyParam(req: Request): Promise<string> {
  const parsed = companyParamsSchema.safeParse(req.params);
  const [row] = parsed.success
    ? await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, parsed.data.companyId))
        .limit(1)
    : [];
  if (!row) throw new DomainError("COMPANY_NOT_FOUND", 404, undefined, "Company not found");
  return row.id;
}

export function registerGrowthInternalRoutes(app: Express): void {
  const router = Router();
  router.use("/internal/growth", authMiddleware);
  router.use("/internal/growth", adminMiddleware);

  router.get(
    "/internal/growth/activations",
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = monthQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ message: "month=YYYY-MM is required", code: "INVALID_MONTH" });
        return;
      }
      const { month } = parsed.data;
      const counts = await countMonthlyActivations(month, {
        unavailableSources: unavailableSources(),
      });
      if (counts.state === "unavailable") {
        res.json({ counts, activations: [], rollForward: null });
        return;
      }
      res.json({
        counts,
        activations: await listMonthlyActivations(month),
        rollForward: await computeRollForward(month),
      });
    })
  );

  router.get(
    "/internal/growth/companies/:companyId/classification",
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await requireCompanyParam(req);
      res.json({ companyId, ...(await getCompanyClassification(companyId)) });
    })
  );

  router.post(
    "/internal/growth/companies/:companyId/classification",
    strictBody(growthClassificationSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await requireCompanyParam(req);
      const body = parsedBody<GrowthClassificationInput>(req);
      const result = await setCompanyClassification({
        companyId,
        classification: body.classification,
        setBy: req.user!.id,
        reason: body.reason ?? null,
      });
      await recordAudit({
        userId: req.user!.id,
        companyId,
        action: "growth.company_classification",
        entityType: "company",
        entityId: companyId,
        before: { classification: result.previousClassification },
        after: { classification: result.classification, reason: body.reason ?? null },
        req,
      });
      res.json({
        companyId,
        ...(await getCompanyClassification(companyId)),
        changed: result.changed,
      });
    })
  );

  router.post(
    "/internal/growth/companies/:companyId/corrections",
    strictBody(growthCorrectionSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await requireCompanyParam(req);
      const body = parsedBody<GrowthCorrectionInput>(req);
      const result = await recordAdminCorrection({
        companyId,
        reference: body.reference,
        reason: body.reason,
        effectiveAt: body.effectiveDate ? dubaiDateToInstant(body.effectiveDate) : new Date(),
        actor: req.user!.id,
      });
      await recordAudit({
        userId: req.user!.id,
        companyId,
        action: "growth.correction",
        entityType: "company",
        entityId: companyId,
        after: { reference: body.reference, reason: body.reason },
        req,
      });
      res.status(result.inserted ? 201 : 200).json({ companyId, ...result });
    })
  );

  router.post(
    "/internal/growth/payments/offline",
    strictBody(growthOfflinePaymentSchema, { allowServerOwned: ["companyId"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<GrowthOfflinePaymentInput>(req);
      const result = await recordOfflineNrPayment({
        companyId: body.companyId,
        amountFils: body.amountFils,
        reference: body.reference,
        receivedAt: dubaiDateToInstant(body.receivedDate),
        actor: req.user!.id,
      });
      await recordAudit({
        userId: req.user!.id,
        companyId: body.companyId,
        action: "growth.offline_payment",
        entityType: "company",
        entityId: body.companyId,
        after: { reference: body.reference, amountFils: body.amountFils },
        req,
      });
      res.status(result.inserted ? 201 : 200).json({ companyId: body.companyId, ...result });
    })
  );

  router.post(
    "/internal/growth/practice-agreements/payments",
    strictBody(growthPracticeAgreementSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<GrowthPracticeAgreementInput>(req);
      const result = await recordPracticeAgreementPayment({
        agreementReference: body.agreementReference,
        firmId: body.firmId ?? null,
        companyIds: body.companyIds,
        receivedAt: dubaiDateToInstant(body.receivedDate),
        amountFils: body.amountFils ?? null,
        actor: req.user!.id,
      });
      await recordAudit({
        userId: req.user!.id,
        action: "growth.practice_agreement_payment",
        entityType: "practice_agreement",
        entityId: null,
        after: {
          agreementReference: result.agreementReference,
          firmId: body.firmId ?? null,
          companyIds: body.companyIds,
        },
        req,
      });
      res.status(201).json(result);
    })
  );

  const badQuery = (res: Response, what: string) =>
    res.status(400).json({ message: `Invalid query: ${what}`, code: "INVALID_QUERY" });

  router.get(
    "/internal/growth/founder",
    asyncHandler(async (req: Request, res: Response) => {
      const q = founderQuerySchema.safeParse(req.query);
      if (!q.success)
        return void badQuery(res, "from/to=YYYY-MM, plan=original_budget|revised_forecast");
      const view = await computeFounderView({
        ...q.data,
        unavailableSources: unavailableSources(),
      });
      const { items: _items, ...body } = view;
      res.json({ ...body, generatedAt: new Date().toISOString() });
    })
  );

  router.get(
    "/internal/growth/founder.csv",
    asyncHandler(async (req: Request, res: Response) => {
      const q = founderQuerySchema.safeParse(req.query);
      if (!q.success)
        return void badQuery(res, "from/to=YYYY-MM, plan=original_budget|revised_forecast");
      const view = await computeFounderView({
        ...q.data,
        unavailableSources: unavailableSources(),
      });
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="growth-founder-${q.data.plan}-${q.data.from}-${q.data.to}.csv"`
      );
      res.send(founderCsv(view));
    })
  );

  router.get(
    "/internal/growth/founder/drilldown",
    asyncHandler(async (req: Request, res: Response) => {
      const q = drilldownQuerySchema.safeParse(req.query);
      if (!q.success) return void badQuery(res, "month=YYYY-MM, metric, channel");
      res.json(await drilldown({ ...q.data, unavailableSources: unavailableSources() }));
    })
  );

  router.get(
    "/internal/growth/founder/snapshots",
    asyncHandler(async (req: Request, res: Response) => {
      const q = snapshotListQuerySchema.safeParse(req.query);
      if (!q.success) return void badQuery(res, "month=YYYY-MM");
      res.json({
        snapshots: await listMonthSnapshots({
          month: q.data.month,
          includePayload: q.data.includePayload === "1" || q.data.includePayload === "true",
        }),
      });
    })
  );

  router.post(
    "/internal/growth/founder/snapshots",
    strictBody(growthSnapshotSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<GrowthSnapshotInput>(req);
      const snapshot = await createMonthSnapshot({
        month: body.month,
        reason: body.reason,
        plan: body.plan ?? "original_budget",
        createdBy: req.user!.id,
        unavailableSources: unavailableSources(),
      });
      await recordAudit({
        userId: req.user!.id,
        action: "growth.month_snapshot",
        entityType: "growth_month_snapshot",
        entityId: snapshot.id,
        after: { month: body.month, revision: snapshot.revision, reason: body.reason },
        req,
      });
      res.status(201).json(snapshot);
    })
  );

  router.get(
    "/internal/growth/plan-versions",
    asyncHandler(async (_req: Request, res: Response) => {
      res.json({ versions: await listPlanVersions() });
    })
  );

  router.post(
    "/internal/growth/plan-versions/seed-original-budget",
    asyncHandler(async (req: Request, res: Response) => {
      const result = await loadOriginalBudgetSeed(req.user!.id);
      if (result.created) {
        await recordAudit({
          userId: req.user!.id,
          action: "growth.plan_seed",
          entityType: "growth_plan_version",
          entityId: result.version.id,
          after: { label: "original_budget", version: result.version.version },
          req,
        });
      }
      res.status(result.created ? 201 : 200).json(result);
    })
  );

  router.post(
    "/internal/growth/plan-versions",
    strictBody(growthPlanVersionSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<GrowthPlanVersionInput>(req);
      const version = await createPlanVersion({
        label: body.label,
        note: body.note ?? null,
        targets: body.targets,
        availableStaffHours: body.availableStaffHours,
        createdBy: req.user!.id,
      });
      await recordAudit({
        userId: req.user!.id,
        action: "growth.plan_version",
        entityType: "growth_plan_version",
        entityId: version.id,
        after: { label: version.label, version: version.version, targets: body.targets.length },
        req,
      });
      res.status(201).json(version);
    })
  );

  router.get(
    "/internal/growth/companies/:companyId/channel",
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await requireCompanyParam(req);
      res.json({ companyId, ...(await getEntityChannel(companyId)) });
    })
  );

  router.post(
    "/internal/growth/companies/:companyId/channel",
    strictBody(growthEntityChannelSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await requireCompanyParam(req);
      const body = parsedBody<GrowthEntityChannelInput>(req);
      const result = await setEntityChannel({
        companyId,
        channel: body.channel,
        sourceRef: body.sourceRef ?? null,
        setBy: req.user!.id,
      });
      await recordAudit({
        userId: req.user!.id,
        companyId,
        action: "growth.entity_channel",
        entityType: "company",
        entityId: companyId,
        before: { channel: result.previousChannel },
        after: { channel: body.channel, sourceRef: body.sourceRef ?? null },
        req,
      });
      res.json({ companyId, ...(await getEntityChannel(companyId)) });
    })
  );

  app.use("/api", router);
}
