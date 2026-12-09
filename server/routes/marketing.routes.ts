import type { Express } from "express";
import { buildLimiter, clientIp } from "../middleware/rateLimit";
import { z } from "zod";
import { normalizeCallbackPhone } from "../../shared/demo-callback";
import { asyncHandler } from "../middleware/errorHandler";
import { sendEmail } from "../services/email.service";
import { getSupportInboxEmail } from "../services/support-inbox";
import { createLogger } from "../config/logger";

const logger = createLogger("marketing");

const callbackRequest = z.object({
  requestId: z.string().uuid(),
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  phone: z.string().transform((input, ctx) => {
    const phone = normalizeCallbackPhone(input);
    if (phone !== null) return phone;
    ctx.addIssue({ code: "custom", message: "Invalid phone number" });
    return z.NEVER;
  }),
  availability: z.string().trim().max(160).optional(),
});

export function registerMarketingRoutes(app: Express) {
  app.post(
    "/api/marketing/demo-request",
    buildLimiter("marketing-demo", {
      windowMs: 15 * 60 * 1000,
      max: 5,
      message: "Try again later",
      keyGenerator: clientIp,
    }),
    asyncHandler(async (req, res) => {
      const parsed = callbackRequest.safeParse(req.body);
      if (!parsed.success) {
        const invalidPhone = parsed.error.issues.some((issue) => issue.path[0] === "phone");
        return res.status(400).json({
          message: "Invalid callback request",
          ...(invalidPhone ? { field: "phone" } : {}),
        });
      }
      const { name, email, phone, availability, requestId } = parsed.data;
      const result = await sendEmail(
        getSupportInboxEmail(),
        "Website demo callback request",
        [
          `Name: ${name}`,
          `Email: ${email}`,
          `Phone: ${phone}`,
          `Availability (Dubai time): ${availability || "Any"}`,
        ].join("\n"),
        {
          replyTo: email,
          category: "marketing-demo",
          sensitive: true,
          idempotencyKey: `marketing-demo:${requestId}`,
        }
      );
      // The outbox stores the request even with no provider (status blocked_no_provider) and
      // releases it when one is configured, so only a failure to store it is an error here.
      if (!result.sent && !result.queued) {
        logger.error({ status: result.status }, "Callback request could not be stored");
        return res.status(503).json({ message: "Callback requests unavailable" });
      }
      return res.status(202).json({ accepted: true, delivered: result.sent });
    })
  );
}
