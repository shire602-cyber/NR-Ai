/**
 * Staff payment-link management (W4-D, R16-14).
 *
 *   GET  /api/companies/:companyId/online-payments/status
 *   GET  /api/companies/:companyId/invoices/:invoiceId/payment-links
 *   POST /api/companies/:companyId/invoices/:invoiceId/payment-links   (503 when no gateway)
 *   POST /api/companies/:companyId/payment-links/:linkId/cancel
 *   GET  /api/companies/:companyId/payment-links/needs-review?limit=&offset=   (T-782)
 *   POST /api/companies/:companyId/payment-links/needs-review/:eventId/resolve  (T-782)
 */
import type { Express, Request, Response } from "express";
import { authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { z } from "zod";
import { DomainError } from "../errors";
import { assertCompanyReachable } from "../middleware/company-reachable";
import { createPaymentLinkBody, type CreatePaymentLinkBody } from "../../shared/validators/portal";
import {
  cancelPaymentLink,
  createPaymentLink,
  listPaymentLinks,
  listPaymentsNeedingReview,
  resolvePaymentNeedingReview,
  paymentsAvailability,
} from "../services/payments";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function access(req: Request): Promise<string> {
  const { companyId } = req.params;
  if (!UUID_RE.test(companyId))
    throw new DomainError("NOT_FOUND", 404, undefined, "Company not found");
  await assertCompanyReachable(req.user!, companyId);
  return companyId;
}

const resolveReviewBody = z
  .object({
    provider: z.string().trim().min(1).max(50),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export function registerPaymentLinkRoutes(app: Express): void {
  app.get(
    "/api/companies/:companyId/online-payments/status",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      await access(req);
      res.json(paymentsAvailability());
    })
  );

  app.get(
    "/api/companies/:companyId/invoices/:invoiceId/payment-links",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await access(req);
      if (!UUID_RE.test(req.params.invoiceId)) throw new DomainError("INVOICE_NOT_FOUND", 404);
      res.json({
        availability: paymentsAvailability(),
        links: await listPaymentLinks(companyId, req.params.invoiceId),
      });
    })
  );

  // T-782: gateway events held for review, the durable signal behind the best-effort notification.
  app.get(
    "/api/companies/:companyId/payment-links/needs-review",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await access(req);
      const num = (v: unknown) =>
        typeof v === "string" && /^\d{1,6}$/.test(v) ? Number(v) : undefined;
      res.json(
        await listPaymentsNeedingReview(companyId, {
          limit: num(req.query.limit),
          offset: num(req.query.offset),
        })
      );
    })
  );

  app.post(
    "/api/companies/:companyId/payment-links/needs-review/:eventId/resolve",
    authMiddleware,
    requireCustomer,
    strictBody(resolveReviewBody),
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await access(req);
      const body = parsedBody<z.infer<typeof resolveReviewBody>>(req);
      await resolvePaymentNeedingReview(
        companyId,
        body.provider,
        req.params.eventId,
        (req.user as { id: string }).id,
        body.note
      );
      res.json({ resolved: true });
    })
  );

  app.post(
    "/api/companies/:companyId/invoices/:invoiceId/payment-links",
    authMiddleware,
    requireCustomer,
    strictBody(createPaymentLinkBody),
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await access(req);
      if (!UUID_RE.test(req.params.invoiceId)) throw new DomainError("INVOICE_NOT_FOUND", 404);
      const body = parsedBody<CreatePaymentLinkBody>(req);
      const { view } = await createPaymentLink({
        companyId,
        invoiceId: req.params.invoiceId,
        createdBy: (req.user as { id: string }).id,
        provider: body.provider ?? null,
        expiresInDays: body.expiresInDays,
        depositAccountId: body.depositAccountId ?? null,
      });
      res.status(201).json(view);
    })
  );

  app.post(
    "/api/companies/:companyId/payment-links/:linkId/cancel",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const companyId = await access(req);
      if (
        !UUID_RE.test(req.params.linkId) ||
        !(await cancelPaymentLink(companyId, req.params.linkId))
      ) {
        throw new DomainError("PAYMENT_LINK_NOT_FOUND", 404, undefined, "No active payment link");
      }
      res.json({ cancelled: true });
    })
  );
}
