import { storage } from "../storage";
import { notificationCopy } from "../../shared/server-copy";
import { createLogger } from "../config/logger";
import { pq } from "./connectors/pq";

const log = createLogger("referral-signup");

/**
 * T-028: record a `pending` referral when a new account registers with `?ref=CODE`.
 *
 * The referee email comes from the account just created, never from the request. Unknown,
 * inactive or expired codes, self-referral and a repeat for the same account are skipped
 * quietly; this never throws, so a bad code can never fail registration. Reward amounts are
 * copied from the code exactly as `/api/referral/track-signup` does; crediting stays in
 * `recordReferralConversion`.
 */
export async function recordSignupReferral(
  rawCode: string | undefined,
  user: { id: string; email: string }
): Promise<{ referralId: string } | null> {
  const code = rawCode?.trim();
  if (!code) return null;
  try {
    const referralCode = await storage.getReferralCodeByCode(code);
    if (!referralCode || !referralCode.isActive) return null;
    if (referralCode.expiresAt && new Date(referralCode.expiresAt) < new Date()) return null;
    if (referralCode.userId === user.id) return null;
    const referrer = await pq<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [
      referralCode.userId,
    ]);
    if (referrer.rows[0]?.email?.toLowerCase() === user.email.toLowerCase()) return null;

    const existing = await pq(
      `SELECT 1 FROM referrals WHERE lower(referee_email) = lower($1) OR referee_id = $2 LIMIT 1`,
      [user.email, user.id]
    );
    if (existing.rows.length > 0) return null;

    const referral = await storage.createReferral({
      referralCodeId: referralCode.id,
      referrerId: referralCode.userId,
      refereeId: user.id,
      refereeEmail: user.email,
      status: "pending",
      signupSource: "link",
      referrerRewardStatus: "pending",
      refereeRewardStatus: "pending",
      referrerRewardAmount: referralCode.referrerRewardValue,
      refereeRewardAmount: referralCode.refereeRewardValue,
    });
    await pq(`UPDATE referral_codes SET total_referrals = total_referrals + 1 WHERE id = $1`, [
      referralCode.id,
    ]);
    await storage
      .createNotification({
        userId: referralCode.userId,
        type: "referral",
        ...notificationCopy(
          "notification.referralSignup.title",
          "notification.referralSignup.message"
        ),
        priority: "normal",
        actionUrl: "/notifications",
      })
      .catch(() => undefined);
    return { referralId: referral.id };
  } catch (err) {
    log.warn({ err }, "referral capture at signup failed; registration continues");
    return null;
  }
}
