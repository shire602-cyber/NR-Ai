/**
 * Public enquiry intake (C1): anonymous `POST /api/public/enquiries`.
 *
 * Creates a channel touch (source inbound_form) and a prospect, or attaches to an existing one by
 * the dedupe rules. Abuse controls: sliding-window rate limit per client IP, hidden honeypot
 * field, Turnstile when configured (fail closed), strictBody. Marketing consent is stored only
 * when the consent box was ticked. The reply carries a reference and nothing about whether the
 * company already existed.
 *
 * The support inbox (SUPPORT_INBOX_EMAIL) gets a notification through the durable outbox, with
 * reply-to set to the visitor; a failure is logged and never fails the request. Nothing is sent to
 * the visitor (TODO C1 slice 2: a confirmation needs an opt-in gate: `isSuppressed` + stored consent).
 */
import { enquiryReference } from "../../shared/enquiry-reference";
import type { Express, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { buildLimiter, clientIp } from "../middleware/rateLimit";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { DomainError } from "../errors";
import { verifyCaptcha } from "../services/security/captcha";
import {
  publicEnquirySchema,
  type PublicEnquiryInput,
} from "../../shared/validators/growth-prospects";
import { ingestTouch } from "../services/growth/prospects";
import { normalizeTrn } from "../services/growth/prospect-match";
import { notifySupport } from "../services/support-inbox";

function envInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function registerPublicEnquiryRoutes(app: Express): void {
  app.post(
    "/api/public/enquiries",
    buildLimiter("public-enquiries", {
      windowMs: envInt("RL_PUBLIC_ENQUIRY_WINDOW_MS", 15 * 60_000),
      max: envInt("RL_PUBLIC_ENQUIRY_MAX", 10),
      message: "Too many enquiries. Please try again later.",
      keyGenerator: clientIp,
    }),
    strictBody(publicEnquirySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = parsedBody<PublicEnquiryInput>(req);
      // Honeypot: a person never sees this field. Nothing is stored.
      if (body.website && body.website.trim() !== "") {
        throw new DomainError("ENQUIRY_REJECTED", 400, undefined, "Enquiry could not be accepted");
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
      if (normalizeTrn(body.trn) === "invalid") {
        throw new DomainError("GROWTH_TRN_INVALID", 400, undefined, "TRN must be 15 digits");
      }
      const externalId = body.requestId ?? randomUUID();
      // The stored payload is the visitor's own words; never the captcha token or the honeypot.
      const payload: Record<string, unknown> = {
        company_name: body.companyName,
        contact_name: body.contactName,
        contact_email: body.email,
        contact_phone: body.phone ?? null,
        jurisdiction: body.jurisdiction ?? null,
        licence_id: body.licenceId ?? null,
        trn: body.trn ?? null,
        current_software: body.currentSoftware ?? null,
        size_band: body.sizeBand ?? null,
        message: body.message ?? null,
        language: body.language ?? null,
        marketing_consent: body.marketingConsent === true,
        partner_ref_claimed: body.partnerRef ?? null,
      };
      const result = await ingestTouch({
        source: "inbound_form",
        externalId,
        legalName: body.companyName,
        jurisdiction: body.jurisdiction,
        licenceId: body.licenceId,
        trn: body.trn,
        language: body.language ?? null,
        currentSoftware: body.currentSoftware,
        sizeBand: body.sizeBand,
        contact: {
          fullName: body.contactName,
          email: body.email,
          phone: body.phone,
          language: body.language ?? null,
          marketingConsent: body.marketingConsent === true,
        },
        payload,
      });
      const reference = enquiryReference(result.touchId);
      const field = (label: string, value: unknown) =>
        value === null || value === undefined || value === "" ? [] : [`${label}: ${value}`];
      await notifySupport({
        subject: `Website enquiry ${reference}`,
        category: "support-enquiry",
        idempotencyKey: `support-enquiry:${externalId}`,
        replyTo: body.email,
        relatedEntityType: "growth_touch",
        relatedEntityId: result.touchId,
        lines: [
          `Reference: ${reference}`,
          ...field("Company", body.companyName),
          ...field("Contact", body.contactName),
          ...field("Email", body.email),
          ...field("Phone", body.phone),
          ...field("Jurisdiction", body.jurisdiction),
          ...field("Licence", body.licenceId),
          ...field("TRN", body.trn),
          ...field("Current software", body.currentSoftware),
          ...field("Size", body.sizeBand),
          ...field("Language", body.language),
          ...field("Message", body.message),
        ],
      });
      res.status(201).json({ received: true, reference });
    })
  );
}
