/**
 * Growth (C2) internal routes: NR platform staff only.
 * GET /api/internal/growth/activations?month=YYYY-MM
 *
 * Gate: authMiddleware + adminMiddleware (platform admin, users.is_admin). Customer company roles
 * (even company owners) get 403; anonymous gets 401. Read-only; the "internal" prefix is skipped by
 * the company-role policy because this module carries its own gate.
 */
import type { Express, Request, Response } from "express";
import { Router } from "express";
import { z } from "zod";
import { adminMiddleware, authMiddleware } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import {
  countMonthlyActivations,
  listMonthlyActivations,
} from "../services/growth/activation-ledger";

const monthQuerySchema = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) });

/** Comma-separated list of growth sources currently flagged unavailable (counts then report "unavailable"). */
function unavailableSources(): string[] {
  return (process.env.GROWTH_UNAVAILABLE_SOURCES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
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
        res.json({ counts, activations: [] });
        return;
      }
      res.json({ counts, activations: await listMonthlyActivations(month) });
    })
  );

  app.use("/api", router);
}
