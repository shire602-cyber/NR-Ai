/**
 * Growth (C1) internal routes: NR platform staff only. Prospect pipeline, dedupe review queue,
 * CSV import/export and the failed-sync queue.
 *
 *   GET  /api/internal/growth/prospects                      list; ?owner ?stage ?source ?due=today (daily queue)
 *   GET  /api/internal/growth/prospects/drilldown            counts by original source and by assist
 *   GET  /api/internal/growth/prospects/export.csv           ?purpose=review|campaign
 *   POST /api/internal/growth/prospects/import/preview       dry run, writes nothing
 *   POST /api/internal/growth/prospects/import/commit
 *   POST /api/internal/growth/prospects/import/reconcile
 *   GET  /api/internal/growth/prospects/:prospectId          touches, contacts, stage history
 *   POST /api/internal/growth/prospects/:prospectId/stage
 *   POST /api/internal/growth/prospects/:prospectId/assign
 *   POST /api/internal/growth/prospects/:prospectId/link-company
 *   POST /api/internal/growth/prospects/:prospectId/opt-out
 *   POST /api/internal/growth/prospects/:prospectId/contacts/:contactId/opt-out
 *   GET  /api/internal/growth/review-queue
 *   POST /api/internal/growth/review-queue/:reviewId/resolve
 *   GET  /api/internal/growth/sync/failures
 *   POST /api/internal/growth/sync/failures/:failureId/replay
 *
 * Gate: authMiddleware + adminMiddleware (platform admin). Customer company roles get 403,
 * anonymous gets 401. Nothing here grants access to any company.
 */
import type { Express, Request, Response } from "express";
import { Router } from "express";
import { z } from "zod";
import { adminMiddleware, authMiddleware } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { DomainError } from "../errors";
import {
  prospectAssignSchema,
  prospectCsvImportSchema,
  prospectLinkCompanySchema,
  prospectListQuerySchema,
  prospectOptOutSchema,
  prospectReviewResolveSchema,
  prospectStageSchema,
  type ProspectAssignInput,
  type ProspectCsvImportInput,
  type ProspectLinkCompanyInput,
  type ProspectOptOutInput,
  type ProspectReviewResolveInput,
  type ProspectStageInput,
} from "../../shared/validators/growth-prospects";
import { recordAudit } from "../services/audit.service";
import {
  assignProspect,
  founderDrilldown,
  getProspectDetail,
  linkCompany,
  listProspects,
  listReviews,
  resolveReview,
  transitionStage,
} from "../services/growth/prospects";
import { recordOptOut } from "../services/growth/prospect-suppression";
import {
  commitProspectCsv,
  exportProspectsCsv,
  previewProspectCsv,
  reconcileProspectCsv,
} from "../services/growth/prospect-csv";
import {
  listSyncFailures,
  registerProspectRetryJob,
  replayFailure,
} from "../services/growth/prospect-sync";

const idParam = z.string().uuid();

function uuidParam(req: Request, name: string): string {
  const parsed = idParam.safeParse(req.params[name]);
  if (!parsed.success) throw new DomainError("INVALID_ID", 400, { parameter: name });
  return parsed.data;
}

function parseQuery<T extends z.ZodTypeAny>(schema: T, req: Request): z.output<T> {
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) {
    throw new DomainError("VALIDATION_ERROR", 400, parsed.error.flatten(), "Invalid query");
  }
  return parsed.data;
}

const exportQuerySchema = z.object({ purpose: z.enum(["review", "campaign"]).optional() });
const failureQuerySchema = z.object({ status: z.enum(["pending", "resolved", "dead"]).optional() });
const reviewQuerySchema = z.object({ status: z.enum(["open", "all"]).optional() });

export function registerGrowthProspectInternalRoutes(app: Express): void {
  registerProspectRetryJob();
  const router = Router();
  router.use("/internal/growth/prospects", authMiddleware, adminMiddleware);
  router.use("/internal/growth/review-queue", authMiddleware, adminMiddleware);
  router.use("/internal/growth/sync", authMiddleware, adminMiddleware);

  router.get(
    "/internal/growth/prospects",
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await listProspects(parseQuery(prospectListQuerySchema, req)));
    })
  );

  router.get(
    "/internal/growth/prospects/drilldown",
    asyncHandler(async (_req: Request, res: Response) => {
      res.json(await founderDrilldown());
    })
  );

  router.get(
    "/internal/growth/prospects/export.csv",
    asyncHandler(async (req: Request, res: Response) => {
      const { purpose = "review" } = parseQuery(exportQuerySchema, req);
      const { csv, rows } = await exportProspectsCsv(purpose);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.prospect_export",
        entityType: "growth_prospect",
        entityId: null,
        after: { purpose, rows },
        req,
      });
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="growth-prospects-${purpose}.csv"`
      );
      res.send(csv);
    })
  );

  router.post(
    "/internal/growth/prospects/import/preview",
    strictBody(prospectCsvImportSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<ProspectCsvImportInput>(req);
      res.json(await previewProspectCsv(body.csv, body.source ?? "csv_import"));
    })
  );

  router.post(
    "/internal/growth/prospects/import/commit",
    strictBody(prospectCsvImportSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<ProspectCsvImportInput>(req);
      const result = await commitProspectCsv(body.csv, body.source ?? "csv_import");
      await recordAudit({
        userId: req.user!.id,
        action: "growth.prospect_import",
        entityType: "growth_prospect",
        entityId: null,
        after: { ...result.stats, invalid: result.invalid },
        req,
      });
      res.status(201).json(result);
    })
  );

  router.post(
    "/internal/growth/prospects/import/reconcile",
    strictBody(prospectCsvImportSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<ProspectCsvImportInput>(req);
      res.json(await reconcileProspectCsv(body.csv, body.source ?? "csv_import"));
    })
  );

  router.get(
    "/internal/growth/prospects/:prospectId",
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await getProspectDetail(uuidParam(req, "prospectId")));
    })
  );

  router.post(
    "/internal/growth/prospects/:prospectId/stage",
    strictBody(prospectStageSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const prospectId = uuidParam(req, "prospectId");
      const body = parsedBody<ProspectStageInput>(req);
      const result = await transitionStage(prospectId, body, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.prospect_stage",
        entityType: "growth_prospect",
        entityId: prospectId,
        before: { stage: result.from },
        after: { stage: result.to, lossReason: body.lossReason ?? null },
        req,
      });
      res.json({ prospectId, ...result });
    })
  );

  router.post(
    "/internal/growth/prospects/:prospectId/assign",
    strictBody(prospectAssignSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const prospectId = uuidParam(req, "prospectId");
      const body = parsedBody<ProspectAssignInput>(req);
      const row = await assignProspect(prospectId, body);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.prospect_assign",
        entityType: "growth_prospect",
        entityId: prospectId,
        after: {
          ownerUserId: row.ownerUserId,
          nextAction: row.nextAction,
          nextActionDue: row.nextActionDue,
        },
        req,
      });
      res.json({
        prospectId,
        ownerUserId: row.ownerUserId,
        nextAction: row.nextAction,
        nextActionDue: row.nextActionDue,
      });
    })
  );

  router.post(
    "/internal/growth/prospects/:prospectId/link-company",
    strictBody(prospectLinkCompanySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const prospectId = uuidParam(req, "prospectId");
      const body = parsedBody<ProspectLinkCompanyInput>(req);
      const row = await linkCompany(prospectId, body.linkedCompanyId);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.prospect_link_company",
        entityType: "growth_prospect",
        entityId: prospectId,
        after: { linkedCompanyId: row.linkedCompanyId, stage: row.stage },
        req,
      });
      res.json({ prospectId, linkedCompanyId: row.linkedCompanyId, stage: row.stage });
    })
  );

  const optOut = (withContact: boolean) =>
    asyncHandler(async (req: Request, res: Response) => {
      const prospectId = uuidParam(req, "prospectId");
      const contactId = withContact ? uuidParam(req, "contactId") : undefined;
      const body = parsedBody<ProspectOptOutInput>(req);
      const result = await recordOptOut({
        prospectId,
        contactId,
        wholeProspect: body.wholeProspect,
        reason: body.reason ?? null,
        source: "nr_staff",
        actor: req.user!.id,
      });
      await recordAudit({
        userId: req.user!.id,
        action: "growth.prospect_opt_out",
        entityType: "growth_prospect",
        entityId: prospectId,
        after: { contactId: contactId ?? null, wholeProspect: result.prospectSuppressed },
        req,
      });
      res.json(result);
    });
  router.post(
    "/internal/growth/prospects/:prospectId/opt-out",
    strictBody(prospectOptOutSchema),
    optOut(false)
  );
  router.post(
    "/internal/growth/prospects/:prospectId/contacts/:contactId/opt-out",
    strictBody(prospectOptOutSchema),
    optOut(true)
  );

  router.get(
    "/internal/growth/review-queue",
    asyncHandler(async (req: Request, res: Response) => {
      const { status = "open" } = parseQuery(reviewQuerySchema, req);
      res.json({ items: await listReviews(status) });
    })
  );

  router.post(
    "/internal/growth/review-queue/:reviewId/resolve",
    strictBody(prospectReviewResolveSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const reviewId = uuidParam(req, "reviewId");
      const body = parsedBody<ProspectReviewResolveInput>(req);
      const result = await resolveReview(reviewId, body.decision, body.note ?? null, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.prospect_review_resolve",
        entityType: "growth_prospect_review",
        entityId: reviewId,
        after: { ...result },
        req,
      });
      res.json(result);
    })
  );

  router.get(
    "/internal/growth/sync/failures",
    asyncHandler(async (req: Request, res: Response) => {
      const { status } = parseQuery(failureQuerySchema, req);
      res.json({ failures: await listSyncFailures(status) });
    })
  );

  router.post(
    "/internal/growth/sync/failures/:failureId/replay",
    asyncHandler(async (req: Request, res: Response) => {
      const failureId = uuidParam(req, "failureId");
      const result = await replayFailure(failureId, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.sync_replay",
        entityType: "growth_sync_failure",
        entityId: failureId,
        after: { ...result },
        req,
      });
      res.json(result);
    })
  );

  app.use("/api", router);
}
