/**
 * Practice quote requests (B1).
 *
 * Public: `POST /api/public/practice-quotes` reuses the enquiry abuse controls (sliding-window
 * rate limit per client IP, honeypot, Turnstile when configured, strictBody) and stores the
 * request, assigns a sales owner and stages a bilingual confirmation in the outbox.
 * Internal (platform admins, NR sales): list, assign, quote, record acceptance, decline.
 * Nothing here grants access to any company; acceptance only creates the commercial engagement.
 */
import type { Express, Request, Response } from "express";
import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { buildLimiter, clientIp } from "../middleware/rateLimit";
import { adminMiddleware, authMiddleware } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { DomainError } from "../errors";
import { verifyCaptcha } from "../services/security/captcha";
import { recordAudit } from "../services/audit.service";
import {
  practiceQuoteAcceptSchema,
  practiceQuoteAssignSchema,
  practiceQuoteDeclineSchema,
  practiceQuoteTermsSchema,
  publicPracticeQuoteSchema,
  type PracticeQuoteAcceptInput,
  type PracticeQuoteTermsInput,
  type PublicPracticeQuoteInput,
} from "../../shared/validators/practice-quotes";
import {
  acceptPracticeQuote,
  assignPracticeQuoteOwner,
  createPracticeQuoteRequest,
  declinePracticeQuote,
  listPracticeQuoteRequests,
  recordPracticeQuote,
} from "../services/practice/quotes";

function envInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const zId = z.string().uuid();
function idParam(req: Request): string {
  const value = req.params.id;
  if (!zId.safeParse(value).success) throw new DomainError("INVALID_ID", 400, { param: "id" });
  return value;
}

export function registerPracticeQuoteRoutes(app: Express): void {
  app.post(
    "/api/public/practice-quotes",
    buildLimiter("public-practice-quotes", {
      windowMs: envInt("RL_PUBLIC_PRACTICE_QUOTE_WINDOW_MS", 15 * 60_000),
      max: envInt("RL_PUBLIC_PRACTICE_QUOTE_MAX", 6),
      message: "Too many requests. Please try again later.",
      keyGenerator: clientIp,
    }),
    strictBody(publicPracticeQuoteSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<PublicPracticeQuoteInput>(req);
      // Honeypot: a person never sees this field. Nothing is stored.
      if (body.website && body.website.trim() !== "") {
        throw new DomainError("ENQUIRY_REJECTED", 400, undefined, "Request could not be accepted");
      }
      const captcha = await verifyCaptcha(body.captchaToken, clientIp(req));
      if (!captcha.ok) {
        res.status(400).json({
          message: "Please complete the bot check and try again.",
          code: "CAPTCHA_FAILED",
          details: { reason: captcha.reason },
        });
        return;
      }
      const created = await createPracticeQuoteRequest(body, body.requestId ?? randomUUID());
      // The reply never says whether the firm was already known or who owns the request.
      res.status(201).json({ received: true, reference: created.reference });
    })
  );

  const router = Router();
  router.use("/internal/practice-quotes", authMiddleware);
  router.use("/internal/practice-quotes", adminMiddleware);

  router.get(
    "/internal/practice-quotes",
    asyncHandler(async (req: Request, res: Response) => {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      const owner = typeof req.query.owner === "string" ? req.query.owner : undefined;
      if (owner && owner !== "unassigned" && !zId.safeParse(owner).success) {
        throw new DomainError("INVALID_ID", 400, { param: "owner" });
      }
      res.json({ quotes: await listPracticeQuoteRequests({ status, owner }) });
    })
  );

  router.post(
    "/internal/practice-quotes/:id/assign",
    strictBody(practiceQuoteAssignSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { salesOwnerUserId } = parsedBody<{ salesOwnerUserId: string }>(req);
      const quote = await assignPracticeQuoteOwner(idParam(req), salesOwnerUserId);
      await recordAudit({
        userId: req.user!.id,
        action: "practice_quote_assign",
        entityType: "practice_quote_request",
        entityId: quote.id,
        req,
        extra: { salesOwnerUserId },
      });
      res.json({ quote });
    })
  );

  router.post(
    "/internal/practice-quotes/:id/quote",
    strictBody(practiceQuoteTermsSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const terms = parsedBody<PracticeQuoteTermsInput>(req);
      const quote = await recordPracticeQuote(idParam(req), terms, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "practice_quote_terms",
        entityType: "practice_quote_request",
        entityId: quote.id,
        req,
        extra: { terms },
      });
      res.json({ quote });
    })
  );

  router.post(
    "/internal/practice-quotes/:id/accept",
    strictBody(practiceQuoteAcceptSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<PracticeQuoteAcceptInput>(req);
      const engagement = await acceptPracticeQuote(idParam(req), body, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "practice_quote_accept",
        entityType: "practice_quote_request",
        entityId: idParam(req),
        req,
        extra: {
          engagementId: engagement.id,
          acceptedVia: body.acceptedVia,
          acceptedByEmail: body.acceptedByEmail,
          grantsClientAccess: false,
        },
      });
      res.status(201).json({ engagement });
    })
  );

  router.post(
    "/internal/practice-quotes/:id/decline",
    strictBody(practiceQuoteDeclineSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const quote = await declinePracticeQuote(idParam(req));
      await recordAudit({
        userId: req.user!.id,
        action: "practice_quote_decline",
        entityType: "practice_quote_request",
        entityId: quote.id,
        req,
      });
      res.json({ quote });
    })
  );

  app.use("/api", router);
}
