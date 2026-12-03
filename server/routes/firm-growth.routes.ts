import type { Express, Request, Response } from "express";
import { Router } from "express";
import { z } from "zod";
import { eq } from "drizzle-orm";

import { authMiddleware } from "../middleware/auth";
import { requireNraAccess } from "../middleware/rbac";
import { asyncHandler } from "../middleware/errorHandler";
import { createLogger } from "../config/logger";
import { db } from "../db";
import { firmGrowthOpportunities } from "../../shared/schema";
import { strictBody } from "../http/strict-body";
import { DomainError } from "../errors";
import {
  updateGrowthOpportunitySchema,
  type UpdateGrowthOpportunityInput,
} from "../../shared/validators/firm-growth";
import { listFirmMemberIds, resolveFirmContext } from "../services/firm/scope";
import { recordAudit } from "../services/audit.service";
import { resolveAccessibleClientIds } from "../services/firm-command-center.service";
import {
  listGrowthOpportunities,
  refreshGrowthOpportunities,
  updateGrowthOpportunity,
} from "../services/firm-growth.service";

const logger = createLogger("firm-growth-routes");

const opportunityIdParamSchema = z.object({ id: z.string().guid() });

async function accessibleClientIdsFor(req: Request): Promise<string[]> {
  const { id: userId, firmRole } = req.user!;
  return resolveAccessibleClientIds(userId, firmRole ?? null);
}

async function requireOpportunityAccess(req: Request, res: Response): Promise<string | null> {
  const parsed = opportunityIdParamSchema.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid opportunity id" });
    return null;
  }

  const [opportunity] = await db
    .select({ companyId: firmGrowthOpportunities.companyId })
    .from(firmGrowthOpportunities)
    .where(eq(firmGrowthOpportunities.id, parsed.data.id))
    .limit(1);
  if (!opportunity) {
    res.status(404).json({ message: "Growth opportunity not found" });
    return null;
  }

  const accessible = await accessibleClientIdsFor(req);
  if (!opportunity.companyId || !accessible.includes(opportunity.companyId)) {
    // Out-of-scope rows are indistinguishable from missing ones (404, never 403).
    res.status(404).json({ message: "Growth opportunity not found" });
    return null;
  }

  return parsed.data.id;
}

/** An owner must be on the caller's own firm roster (null = unassigned). */
async function requireFirmOwner(req: Request, ownerUserId: string | null | undefined) {
  if (!ownerUserId) return;
  const { id, firmRole } = req.user!;
  const ctx = await resolveFirmContext({ id, firmRole: firmRole ?? null, isAdmin: false });
  const members = ctx ? await listFirmMemberIds(ctx.firmId, ctx.isNr) : [];
  if (!members.includes(ownerUserId)) throw new DomainError("ASSIGNEE_NOT_FOUND", 404);
}

export function registerFirmGrowthRoutes(app: Express): void {
  const router = Router();

  router.use(authMiddleware);
  // NR-only revenue ops (keyed on NR staff); other firms never reach these.
  router.use(requireNraAccess());

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const companyIds = await accessibleClientIdsFor(req);
      const dashboard = await listGrowthOpportunities(companyIds);
      res.json(dashboard);
    })
  );

  router.post(
    "/refresh",
    asyncHandler(async (req: Request, res: Response) => {
      const companyIds = await accessibleClientIdsFor(req);
      const refresh = await refreshGrowthOpportunities(companyIds);
      const dashboard = await listGrowthOpportunities(companyIds);
      await recordAudit({
        userId: req.user?.id,
        action: "firm_growth_opportunities_refresh",
        entityType: "firm_growth_opportunity",
        req,
        extra: { refresh },
      });
      res.json({ refresh, ...dashboard });
    })
  );

  router.patch(
    "/:id",
    strictBody(updateGrowthOpportunitySchema, { allowServerOwned: ["status"] }),
    asyncHandler(async (req: Request, res: Response) => {
      const opportunityId = await requireOpportunityAccess(req, res);
      if (!opportunityId) return;

      const {
        status,
        ownerUserId,
        snoozedUntil,
        resolutionNote,
        note,
        actionType: requestedAction,
      }: UpdateGrowthOpportunityInput = req.body;
      await requireFirmOwner(req, ownerUserId);
      const actionType =
        requestedAction ??
        (status === "accepted"
          ? "accept"
          : status === "dismissed"
            ? "dismiss"
            : status === "completed"
              ? "complete"
              : status === "snoozed"
                ? "snooze"
                : ownerUserId !== undefined
                  ? "assign"
                  : "note");

      const updatePayload: Parameters<typeof updateGrowthOpportunity>[2] = { actionType };
      if (status !== undefined) updatePayload.status = status;
      if (ownerUserId !== undefined) updatePayload.ownerUserId = ownerUserId;
      if (snoozedUntil !== undefined) {
        updatePayload.snoozedUntil = snoozedUntil ? new Date(snoozedUntil) : null;
      }
      if (resolutionNote !== undefined) updatePayload.resolutionNote = resolutionNote;
      if (note !== undefined) updatePayload.note = note;

      const updated = await updateGrowthOpportunity(opportunityId, req.user!.id, updatePayload);
      if (!updated) return res.status(404).json({ message: "Growth opportunity not found" });

      await recordAudit({
        userId: req.user?.id,
        companyId: updated.companyId,
        action: `firm_growth_opportunity_${actionType}`,
        entityType: "firm_growth_opportunity",
        entityId: updated.id,
        after: updated,
        req,
      });

      res.json(updated);
    })
  );

  app.use("/api/firm/growth-opportunities", router);
  logger.info("Firm growth opportunity routes registered at /api/firm/growth-opportunities/*");
}
