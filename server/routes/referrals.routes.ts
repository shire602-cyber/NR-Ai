import { Router, type Express, type Request, type Response } from "express";
import { storage } from "../storage";
import { authMiddleware } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { z } from "zod";
import { pq } from "../services/connectors/pq";
import { strictBody } from "../http/strict-body";
import { buildLimiter } from "../middleware/rateLimit";
import { zEmail, zText } from "../../shared/validators/primitives";
import { generateReferralCode } from "../services/referral-code";
import { notifyReferrer } from "../services/referral-signup";

// T-029: track-signup writes rows and notifies a user, so it is throttled per user.
const trackSignupLimiter = buildLimiter("referral-track-signup", {
  windowMs: 60_000,
  max: 10,
  message: "Too many referral submissions. Please try again later.",
});

const trackSignupSchema = z.object({
  code: zText(64, { min: 1 }),
  refereeEmail: zEmail,
  source: zText(32).optional(),
});

export function registerReferralRoutes(app: Express) {
  const router = Router();

  // Protect every referral endpoint at the router level.
  router.use(authMiddleware);

  // =====================================
  // REFERRAL SYSTEM
  // =====================================

  // Get user's referral code
  router.get(
    "/my-code",
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user!.id;
      let referralCode = await storage.getReferralCodeByUserId(userId);

      // Auto-generate referral code if not exists
      if (!referralCode) {
        const code = generateReferralCode();
        referralCode = await storage.createReferralCode({
          userId,
          code,
          isActive: true,
          referrerRewardType: "credit",
          referrerRewardValue: 50, // AED 50 credit
          refereeRewardType: "discount",
          refereeRewardValue: 20, // 20% discount
          totalReferrals: 0,
          successfulReferrals: 0,
          totalRewardsEarned: 0,
        });
      }

      res.json(referralCode);
    })
  );

  // Get referral stats
  router.get(
    "/stats",
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user!.id;
      const referralCode = await storage.getReferralCodeByUserId(userId);
      const referrals = await storage.getReferralsByReferrerId(userId);

      const stats = {
        code: referralCode?.code || null,
        totalReferrals: referralCode?.totalReferrals || 0,
        successfulReferrals: referralCode?.successfulReferrals || 0,
        pendingReferrals: referrals.filter(
          (r) => r.status === "pending" || r.status === "signed_up" || r.status === "unverified"
        ).length,
        totalRewardsEarned: referralCode?.totalRewardsEarned || 0,
        recentReferrals: referrals.slice(0, 10),
      };

      res.json(stats);
    })
  );

  // Validate referral code (for signup)
  router.get(
    "/validate/:code",
    asyncHandler(async (req: Request, res: Response) => {
      const { code } = req.params;
      const referralCode = await storage.getReferralCodeByCode(code);

      if (!referralCode || !referralCode.isActive) {
        return res.status(404).json({
          valid: false,
          message: "Invalid or expired referral code",
          code: "REFERRAL_CODE_INVALID",
        });
      }

      if (referralCode.expiresAt && new Date(referralCode.expiresAt) < new Date()) {
        return res.status(400).json({
          valid: false,
          message: "Referral code has expired",
          code: "REFERRAL_CODE_EXPIRED",
        });
      }

      res.json({
        valid: true,
        discount: referralCode.refereeRewardValue,
        discountType: referralCode.refereeRewardType,
      });
    })
  );

  // Track referral signup
  router.post(
    "/track-signup",
    trackSignupLimiter,
    strictBody(trackSignupSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { code, refereeEmail, source } = req.body as z.output<typeof trackSignupSchema>;

      const referralCode = await storage.getReferralCodeByCode(code);
      if (!referralCode || !referralCode.isActive) {
        return res
          .status(400)
          .json({ message: "Invalid referral code", code: "REFERRAL_CODE_INVALID" });
      }
      const self = await pq<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [
        referralCode.userId,
      ]);
      if (self.rows[0]?.email?.toLowerCase() === refereeEmail.toLowerCase()) {
        return res
          .status(400)
          .json({ message: "You cannot refer yourself", code: "SELF_REFERRAL" });
      }

      // Idempotent per referee email: a repeat returns the existing row and bumps nothing. The
      // referral counts (and the referrer is told) only once the referee's email is verified.
      const referee = await storage.getUserByEmail(refereeEmail);
      const { referral, created } = await storage.recordReferralSignup({
        referralCodeId: referralCode.id,
        referrerId: referralCode.userId,
        refereeId: referee?.id ?? null,
        refereeEmail,
        signupSource: source || "link",
        referrerRewardAmount: referralCode.referrerRewardValue ?? null,
        refereeRewardAmount: referralCode.refereeRewardValue ?? null,
        emailVerified: Boolean(referee?.emailVerified),
      });
      if (created && referral.status === "pending") await notifyReferrer(referralCode.userId);

      res.json(referral);
    })
  );

  // Rewards earned or received (R19-11): applied as a Stripe credit/coupon on the referred
  // customer's first paid invoice, or ledgered here when Stripe is not configured.
  router.get(
    "/credits",
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user!.id;
      const { rows } = await pq(
        `SELECT id, beneficiary, kind, amount_fils AS "amountFils", percent_off AS "percentOff",
                currency, status, note, created_at AS "createdAt", applied_at AS "appliedAt"
           FROM billing_credits WHERE user_id = $1 ORDER BY created_at DESC`,
        [userId]
      );
      res.json(rows);
    })
  );

  // Mount under /api/referral so the router-level authMiddleware does not
  // short-circuit unrelated paths (including the SPA root).
  app.use("/api/referral", router);
}
