import type { Express, Request, Response } from "express";
import { bypassesTrialLock } from "../middleware/trialAccessPolicy";
import { billingCheckoutBody } from "../../shared/validators/route-bodies";
import { parsedBody } from "../http/parsed-body";
import { adminMiddleware, authMiddleware, requireCustomer } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { assertCompanyReachable } from "../middleware/company-reachable";
import { ensurePriceBook } from "../services/billing/plan-prices";
import { storage } from "../storage";
import {
  billingEnforced,
  companyEntitlement,
  ensureFreeSubscription,
  getAllPlanDefinitions,
  getTierLimits,
  getUsage,
  usagePeriod,
  type CompanyEntitlement,
} from "../middleware/featureGate";
import {
  changeSubscriptionPlan,
  createCheckoutSession,
  createPortalSession,
  handleWebhookEvent,
  getStripe,
  isStripeConfigured,
} from "../services/stripe.service";
import { requirePermission } from "../middleware/companyRolePolicy";
import { requireCompanyScope } from "../middleware/companyScope";
import { strictBody } from "../http/strict-body";
import { pq } from "../services/connectors/pq";
import { z } from "zod";
import { createLogger } from "../config/logger";
import { errorMessage } from "../errors";
import { TRIAL_DAYS, TRIAL_END_BEHAVIOUR, trialState, type TrialState } from "../../shared/trial";
import {
  EINVOICE_PLAN_ID,
  NO_PLAN_ID,
  PAID_PLAN_IDS,
  isCheckoutPlanId,
  isPaidPlanId,
  publicLimits,
} from "../../shared/plans";
import {
  LIFTED_CAP,
  adminEInvoiceCapBody,
  type AdminEInvoiceCapBody,
  anchorEInvoiceSubscription,
  clearEInvoiceLastPlan,
  internalAllowanceStatus,
  reconcileUnmetered,
  setPerYearCap,
} from "../services/billing/einvoice-allowance";
import {
  activationRequestBody,
  adminSetPlanBody,
  chosenPlanBody,
  type ActivationRequestBody,
  type AdminSetPlanBody,
  type ChosenPlanBody,
} from "../../shared/validators/plans";
import {
  listTrialsForAdmin,
  onPlanActivated,
  recordPlanChoice,
  requestActivation,
} from "../services/billing/plan-choice";
import { zUuid } from "../../shared/validators/primitives";
import { recordAudit } from "../services/audit.service";
import { companyStorageBytes } from "../services/storage-usage";

const log = createLogger("billing");

/**
 * The trial banner's state for a company without a paid plan (null once on a paid plan). The end
 * is the gate's own end (shared/trial.ts trialEndDate), never a rounded length.
 */
function trialFromEntitlement(ent: CompanyEntitlement): TrialState | null {
  if (ent.state === "active" || !ent.trialStartedAt) return null;
  return trialState(ent.trialStartedAt, new Date(), TRIAL_DAYS, ent.trialEndsAt);
}

export function registerBillingRoutes(app: Express) {
  // Plans (public): built from shared/plans.ts, the same module the pricing page renders.
  app.get(
    "/api/billing/plans",
    asyncHandler(async (_req: Request, res: Response) => {
      // 503 PLAN_PRICES_UNAVAILABLE when the price table cannot be read and nothing ever loaded:
      // the public catalog never prints the defaults (the owner may have changed them).
      await ensurePriceBook();
      res.json(getAllPlanDefinitions());
    })
  );

  // Current subscription and what the company may do now (trial / active / expired).
  app.get(
    "/api/companies/:companyId/billing/subscription",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;

      await assertCompanyReachable(req.user!, companyId);

      const ent = await companyEntitlement(companyId);
      // A company with no subscription row has no paid plan (the 0113 trigger normally creates
      // one); firm-billed client books (ent === null) are billed through the firm engagement.
      const subscription = (await storage.getSubscription(companyId)) ?? {
        companyId,
        planId: NO_PLAN_ID,
        status: "active",
        isDefault: true,
        invoicesCreatedThisMonth: 0,
        receiptsCreatedThisMonth: 0,
        aiCreditsUsedThisMonth: 0,
      };
      // Explicit projection (T-405): this route is open to every company role, so the raw
      // subscriptions row (Stripe ids, internal limit columns) must not be returned. The client
      // only needs to know whether a Stripe customer / subscription exists.
      const row = subscription as Partial<Awaited<ReturnType<typeof storage.getSubscription>>> & {
        planId: string;
        status: string;
      };
      res.set("Cache-Control", "private, no-store").json({
        subscription: {
          id: row.id ?? null,
          planId: row.planId,
          planName: row.planName ?? null,
          status: row.status,
          billingCycle: row.billingCycle ?? null,
          currentPeriodEnd: row.currentPeriodEnd ?? null,
          cancelAtPeriodEnd: row.cancelAtPeriodEnd ?? false,
          invoicesCreatedThisMonth: row.invoicesCreatedThisMonth ?? 0,
          receiptsCreatedThisMonth: row.receiptsCreatedThisMonth ?? 0,
          aiCreditsUsedThisMonth: row.aiCreditsUsedThisMonth ?? 0,
          stripeCheckoutCompleted: row.stripeCheckoutCompleted ?? false,
          hasStripeCustomer: Boolean(row.stripeCustomerId),
          hasStripeSubscription: Boolean(row.stripeSubscriptionId),
        },
        limits: publicLimits(ent?.limits ?? getTierLimits(subscription.planId)),
        entitlement: ent
          ? {
              state: ent.state,
              planId: ent.planId,
              storedPlanId: ent.storedPlanId,
              features: ent.features,
              limits: publicLimits(ent.limits),
              trialEndsAt: ent.trialEndsAt,
              // STEP4: informational (the gates never read it).
              chosenPlan: ent.chosenPlan,
              activationRequestedAt: ent.activationRequestedAt,
            }
          : { state: "firm", planId: null, storedPlanId: subscription.planId, features: null },
        // Plan gates follow server/middleware/featureGate.ts billingEnforced(): the client locks
        // exactly what the API refuses, and nothing while enforcement is off.
        enforcement: billingEnforced() && ent !== null,
        trialLocked: billingEnforced() && ent?.state === "expired" && !bypassesTrialLock(req.user!),
        trialDays: TRIAL_DAYS,
        // The Upgrade button becomes "Contact us" while checkout cannot work.
        checkoutAvailable: isStripeConfigured(),
        trial: ent ? trialFromEntitlement(ent) : null,
        trialEndBehaviour: TRIAL_END_BEHAVIOUR,
      });
    })
  );

  // Get usage counters
  app.get(
    "/api/companies/:companyId/billing/usage",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;

      await assertCompanyReachable(req.user!, companyId);

      const ent = await companyEntitlement(companyId);
      const limits = ent?.limits ?? getTierLimits(NO_PLAN_ID);
      const storageMb =
        Math.round(((await companyStorageBytes(companyId)) / (1024 * 1024)) * 10) / 10;
      const [invoices, receipts, aiCalls, users] = await Promise.all([
        getUsage(companyId, "invoices"),
        getUsage(companyId, "receipts"),
        getUsage(companyId, "ai_calls"),
        getUsage(companyId, "team_members"),
      ]);

      res.json({
        plan: ent?.planId ?? null,
        planState: ent?.state ?? "firm",
        period: usagePeriod(),
        enforcement: billingEnforced() && ent !== null,
        usage: {
          invoices: { used: invoices, limit: limits.maxInvoicesPerMonth },
          receipts: { used: receipts, limit: limits.maxReceiptsPerMonth },
          aiCredits: { used: aiCalls, limit: limits.aiCreditsPerMonth },
          users: { used: users, limit: limits.maxUsers },
          storage: { used: storageMb, limit: limits.maxStorageMb },
        },
      });
    })
  );

  // NR admin: set a company's plan while online checkout is not configured (the "contact us"
  // path), or remove it ("none": trial if it has not ended, else read-only). Audited.
  app.put(
    "/api/admin/companies/:companyId/plan",
    authMiddleware,
    adminMiddleware,
    strictBody(adminSetPlanBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const company = zUuid.safeParse(companyId).success
        ? await storage.getCompany(companyId)
        : undefined;
      if (!company) {
        return res.status(404).json({ message: "Company not found", code: "NOT_FOUND" });
      }
      const body = parsedBody<AdminSetPlanBody>(req);
      const before = await companyEntitlement(companyId);
      await ensureFreeSubscription(companyId);
      const paid = body.planId !== "none";
      const planId = paid ? body.planId : NO_PLAN_ID;
      const limits = getTierLimits(planId);
      await pq(
        `UPDATE subscriptions
            SET plan_id = $2, plan_name = $3, status = 'active',
                billing_cycle = COALESCE($4, billing_cycle),
                max_users = $5, max_invoices = $6, max_receipts = $7, max_companies = $8,
                max_storage_mb = $9, ai_credits_per_month = $10,
                trial_ends_at = CASE WHEN $11::boolean THEN $12::timestamptz ELSE trial_ends_at END,
                current_period_start = CASE WHEN $13::boolean THEN now() ELSE current_period_start END,
                updated_at = now()
          WHERE id = (SELECT id FROM subscriptions WHERE company_id = $1
                       ORDER BY created_at DESC LIMIT 1)`,
        [
          companyId,
          planId,
          paid ? planId.charAt(0).toUpperCase() + planId.slice(1) : "Free",
          body.billingCycle ?? null,
          limits.maxUsers,
          limits.maxInvoicesPerMonth,
          limits.maxReceiptsPerMonth,
          limits.maxCompanies,
          limits.maxStorageMb,
          limits.aiCreditsPerMonth,
          body.trialEndsAt !== undefined,
          body.trialEndsAt ?? null,
          paid,
        ]
      );
      // A paid plan answers the customer's activation request: clear it and queue the
      // "your plan is active" email (outbox, once per company + plan).
      if (isPaidPlanId(body.planId)) {
        await onPlanActivated(companyId, body.planId, body.billingCycle ?? null);
      }
      // The E-invoicing package is annual: its internal document safeguard counts subscription
      // years from the day it was first activated (carry-over of unused documents needs the anchor).
      if (body.planId === EINVOICE_PLAN_ID) await anchorEInvoiceSubscription(companyId);
      else if (isPaidPlanId(body.planId)) await clearEInvoiceLastPlan(companyId);
      const after = await companyEntitlement(companyId);
      await recordAudit({
        userId: req.user!.id,
        companyId,
        action: "billing.plan_set",
        entityType: "subscription",
        entityId: companyId,
        before: before ? { planId: before.storedPlanId, state: before.state } : null,
        after: {
          chosenPlanId: before?.chosenPlan?.planId ?? null,
          planId: after?.storedPlanId ?? planId,
          state: after?.state ?? null,
          billingCycle: body.billingCycle ?? null,
          trialEndsAt: body.trialEndsAt ?? null,
          note: body.note ?? null,
        },
        req,
      });
      res.json({
        companyId,
        state: after?.state ?? null,
        planId: after?.planId ?? null,
        storedPlanId: after?.storedPlanId ?? planId,
        trialEndsAt: after?.trialEndsAt ?? null,
      });
    })
  );

  // NR admin only: the internal e-invoice document cap of a company on the E-invoicing package.
  // Never reachable by a tenant and never shown to one; every change is audited with its reason.
  app.get(
    "/api/admin/companies/:companyId/einvoice-cap",
    authMiddleware,
    adminMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      if (!zUuid.safeParse(companyId).success || !(await storage.getCompany(companyId))) {
        return res.status(404).json({ message: "Company not found", code: "NOT_FOUND" });
      }
      res.set("Cache-Control", "private, no-store").json({
        companyId,
        status: await internalAllowanceStatus(companyId),
      });
    })
  );
  // Claim inbound documents that were stored unmetered (metering failed on receipt) and clear
  // their marks. NR admin only, audited.
  app.post(
    "/api/admin/companies/:companyId/einvoice-cap/reconcile",
    authMiddleware,
    adminMiddleware,
    strictBody(z.object({}).strict()),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      if (!zUuid.safeParse(companyId).success || !(await storage.getCompany(companyId))) {
        return res.status(404).json({ message: "Company not found", code: "NOT_FOUND" });
      }
      // The reconciliation and its audit row commit together.
      const result = await reconcileUnmetered(companyId, new Date(), {
        userId: req.user!.id,
        ip: req.ip ?? null,
        userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
      });
      res.json({ companyId, ...result });
    })
  );
  app.put(
    "/api/admin/companies/:companyId/einvoice-cap",
    authMiddleware,
    adminMiddleware,
    strictBody(adminEInvoiceCapBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      if (!zUuid.safeParse(companyId).success || !(await storage.getCompany(companyId))) {
        return res.status(404).json({ message: "Company not found", code: "NOT_FOUND" });
      }
      // The limit only exists for a company on the package: never create state for another plan.
      if ((await companyEntitlement(companyId))?.storedPlanId !== EINVOICE_PLAN_ID) {
        return res.status(409).json({
          message: "This company is not on the E-invoicing package",
          code: "NOT_EINVOICE_PACKAGE",
        });
      }
      const body = parsedBody<AdminEInvoiceCapBody>(req);
      const next = body.lift === true ? LIFTED_CAP : (body.perYear ?? null);
      // The change and its audit row (actor, previous and new value, reason) commit together.
      const { current } = await setPerYearCap(companyId, next, {
        userId: req.user!.id,
        reason: body.reason,
        ip: req.ip ?? null,
        userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
      });
      res.json({ companyId, perYear: current, lifted: body.lift === true });
    })
  );

  // STEP4 (admin): one company's plan, the customer's choice and any activation request.
  app.get(
    "/api/admin/companies/:companyId/plan",
    authMiddleware,
    adminMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const company = zUuid.safeParse(companyId).success
        ? await storage.getCompany(companyId)
        : undefined;
      if (!company) {
        return res.status(404).json({ message: "Company not found", code: "NOT_FOUND" });
      }
      const ent = await companyEntitlement(companyId);
      res.json(
        ent
          ? {
              companyId,
              state: ent.state,
              planId: ent.planId,
              storedPlanId: ent.storedPlanId,
              trialEndsAt: ent.trialEndsAt,
              chosenPlan: ent.chosenPlan,
              activationRequestedAt: ent.activationRequestedAt,
            }
          : { companyId, state: "firm", planId: null, storedPlanId: null, chosenPlan: null }
      );
    })
  );

  // STEP4 (admin): trials and the plan each customer chose, activation requests first.
  app.get(
    "/api/admin/billing/trials",
    authMiddleware,
    adminMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      res.json({ trials: await listTrialsForAdmin(new Date(), 200, req.user!.id) });
    })
  );

  // STEP4: the plan the customer wants after the trial (never changes what they can do now).
  // RBAC: covered by the central rule MUT companies/*/billing/** -> billing.manage.
  async function chosenPlanContext(req: Request, res: Response, forActivation = false) {
    const { companyId } = req.params;
    if (!zUuid.safeParse(companyId).success || !(await storage.getCompany(companyId))) {
      res.status(404).json({ message: "Company not found", code: "NOT_FOUND" });
      return null;
    }
    const ent = await companyEntitlement(companyId);
    if (!ent) {
      res.status(409).json({
        message: "This company is billed through your accounting firm.",
        code: "FIRM_BILLED",
        messageKey: "forms.serverErrors.FIRM_BILLED",
      });
      return null;
    }
    if (ent.state === "active") {
      res.status(409).json({
        message: "This company is already on a paid plan.",
        code: "PLAN_ALREADY_ACTIVE",
        messageKey: "forms.serverErrors.PLAN_ALREADY_ACTIVE",
      });
      return null;
    }
    if (forActivation && isStripeConfigured()) {
      res.status(409).json({
        message: "Online checkout is available: activate your plan there.",
        code: "CHECKOUT_AVAILABLE",
        messageKey: "forms.serverErrors.CHECKOUT_AVAILABLE",
      });
      return null;
    }
    return { companyId, ent };
  }

  app.put(
    "/api/companies/:companyId/billing/chosen-plan",
    authMiddleware,
    requireCustomer,
    requireCompanyScope,
    requirePermission("billing.manage"),
    strictBody(chosenPlanBody),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await chosenPlanContext(req, res);
      if (!ctx) return;
      const body = parsedBody<ChosenPlanBody>(req);
      const { after } = await recordPlanChoice(
        ctx.companyId,
        { planId: body.planId, billingCycle: body.billingCycle, source: "settings" },
        { userId: req.user!.id, req }
      );
      res.json({ chosenPlan: after });
    })
  );

  app.post(
    "/api/companies/:companyId/billing/activation-request",
    authMiddleware,
    requireCustomer,
    requireCompanyScope,
    requirePermission("billing.manage"),
    strictBody(activationRequestBody),
    asyncHandler(async (req: Request, res: Response) => {
      const ctx = await chosenPlanContext(req, res, true);
      if (!ctx) return;
      if (!ctx.ent.chosenPlan) {
        return res.status(409).json({
          message: "Choose a plan first.",
          code: "NO_PLAN_CHOSEN",
          messageKey: "forms.serverErrors.NO_PLAN_CHOSEN",
        });
      }
      const body = parsedBody<ActivationRequestBody>(req);
      const user = await storage.getUser(req.user!.id);
      const result = await requestActivation(
        ctx.companyId,
        {
          id: req.user!.id,
          name: user?.name ?? req.user!.email ?? "",
          email: user?.email ?? req.user!.email ?? "",
        },
        body.note,
        req
      );
      res.status(202).json(result);
    })
  );

  // VAT-inclusive subscription invoices and receipts (R19-16).
  app.get(
    "/api/companies/:companyId/billing/documents",
    authMiddleware,
    requireCustomer,
    requireCompanyScope,
    requirePermission("billing.manage"),
    asyncHandler(async (req: Request, res: Response) => {
      const { rows } = await pq(
        `SELECT id, kind, number, stripe_invoice_id AS "stripeInvoiceId", plan_id AS "planId",
                billing_cycle AS "billingCycle", seat_count AS "seatCount", period_start AS "periodStart",
                period_end AS "periodEnd", subtotal_fils AS "subtotalFils", vat_fils AS "vatFils",
                discount_fils AS "discountFils", total_fils AS "totalFils", currency, status,
                issued_at AS "issuedAt", paid_at AS "paidAt"
           FROM billing_documents WHERE company_id = $1 ORDER BY issued_at DESC LIMIT 200`,
        [req.params.companyId]
      );
      res.json(rows);
    })
  );

  // Referral and other credits on this company (R19-11).
  app.get(
    "/api/companies/:companyId/billing/credits",
    authMiddleware,
    requireCustomer,
    requireCompanyScope,
    requirePermission("billing.manage"),
    asyncHandler(async (req: Request, res: Response) => {
      const { rows } = await pq(
        `SELECT id, beneficiary, source, kind, amount_fils AS "amountFils", percent_off AS "percentOff",
                currency, status, stripe_ref AS "stripeRef", note, created_at AS "createdAt",
                applied_at AS "appliedAt"
           FROM billing_credits WHERE company_id = $1 ORDER BY created_at DESC`,
        [req.params.companyId]
      );
      res.json(rows);
    })
  );

  // Plan / cycle / seat change with proration (R19-16).
  const changePlanBody = z
    .object({
      planId: z.enum(PAID_PLAN_IDS).optional(),
      billingCycle: z.enum(["monthly", "yearly"]).optional(),
      seats: z.number().int().min(1).max(1000).optional(),
    })
    .strict();
  app.post(
    "/api/companies/:companyId/billing/change-plan",
    authMiddleware,
    requireCustomer,
    requireCompanyScope,
    requirePermission("billing.manage"),
    strictBody(changePlanBody),
    asyncHandler(async (req: Request, res: Response) => {
      if (!isStripeConfigured()) {
        return res
          .status(503)
          .json({ message: "Payment processing not configured", code: "STRIPE_NOT_CONFIGURED" });
      }
      const result = await changeSubscriptionPlan(
        req.params.companyId,
        parsedBody<z.output<typeof changePlanBody>>(req)
      );
      res.json({ ...result, proration: "create_prorations" });
    })
  );

  // Create Stripe Checkout session
  app.post(
    "/api/companies/:companyId/billing/checkout",
    authMiddleware,
    requireCustomer,
    strictBody(billingCheckoutBody),
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;
      const { planId, billingCycle } = parsedBody<{
        planId: string;
        billingCycle: "monthly" | "yearly";
      }>(req);

      await assertCompanyReachable(req.user!, companyId);

      if (!isStripeConfigured()) {
        return res
          .status(503)
          .json({ message: "Payment processing not configured", code: "STRIPE_NOT_CONFIGURED" });
      }

      if (!planId || !billingCycle) {
        return res
          .status(400)
          .json({ message: "planId and billingCycle are required", code: "PLAN_REQUIRED_FIELDS" });
      }

      if (!isCheckoutPlanId(planId)) {
        return res.status(400).json({ message: "Invalid plan", code: "INVALID_PLAN" });
      }
      // The E-invoicing package is sold per year only.
      if (planId === EINVOICE_PLAN_ID && billingCycle !== "yearly") {
        return res
          .status(400)
          .json({ message: "This package is billed yearly", code: "INVALID_BILLING_CYCLE" });
      }

      if (!["monthly", "yearly"].includes(billingCycle)) {
        return res
          .status(400)
          .json({ message: "Invalid billing cycle", code: "INVALID_BILLING_CYCLE" });
      }

      const origin = req.headers.origin || req.headers.referer || "http://localhost:5000";
      const successUrl = `${origin}/subscription?success=true`;
      const cancelUrl = `${origin}/subscription?cancelled=true`;

      const url = await createCheckoutSession(
        companyId,
        planId,
        billingCycle,
        successUrl,
        cancelUrl
      );
      res.json({ url });
    })
  );

  // Create Stripe Customer Portal session
  app.post(
    "/api/companies/:companyId/billing/portal",
    authMiddleware,
    requireCustomer,
    asyncHandler(async (req: Request, res: Response) => {
      const { companyId } = req.params;

      await assertCompanyReachable(req.user!, companyId);

      const subscription = await storage.getSubscription(companyId);
      if (!subscription?.stripeCustomerId) {
        return res.status(400).json({
          message: "No billing account found. Please subscribe first.",
          code: "NO_BILLING_ACCOUNT",
        });
      }

      const origin = req.headers.origin || req.headers.referer || "http://localhost:5000";
      const url = await createPortalSession(
        subscription.stripeCustomerId,
        `${origin}/subscription`
      );
      res.json({ url });
    })
  );

  // Stripe webhook (no auth — verified via signature)
  app.post(
    "/api/webhooks/stripe",
    asyncHandler(async (req: Request, res: Response) => {
      const stripeClient = getStripe();
      if (!stripeClient) {
        return res.status(503).json({ message: "Stripe not configured" });
      }

      const sig = req.headers["stripe-signature"];
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

      if (!sig || !webhookSecret) {
        return res
          .status(400)
          .json({ message: "Missing signature or webhook secret", code: "INVALID_SIGNATURE" });
      }

      let event;
      try {
        event = stripeClient.webhooks.constructEvent(req.body, sig, webhookSecret);
      } catch (err: unknown) {
        log.error({ error: errorMessage(err) }, "Stripe webhook signature verification failed");
        return res
          .status(400)
          .json({ message: `Webhook Error: ${errorMessage(err)}`, code: "INVALID_SIGNATURE" });
      }

      await handleWebhookEvent(event);
      res.json({ received: true });
    })
  );
}
