import { storage } from "../storage";
import { notificationCopy } from "../../shared/server-copy";
import { createLogger } from "../config/logger";
import { pq } from "./connectors/pq";
import { dubaiDayRange } from "./growth/dubai-time";

const log = createLogger("referral-signup");

/**
 * The referee's email is now verified (T-029): activate their pending referrals (count them and
 * notify the referrer). Idempotent; never throws, so verification can never fail because of it.
 */
export async function activateReferralsOnVerification(user: { id: string }): Promise<number> {
  try {
    const activated = await storage.activateVerifiedReferrals(user);
    for (const referral of activated) await notifyReferrer(referral.referrerId);
    return activated.length;
  } catch (err) {
    log.warn({ err }, "referral activation after email verification failed");
    return 0;
  }
}

/** T-046: most referral-signup notifications one referrer (one code) gets per UAE day. */
export const REFERRAL_NOTIFICATIONS_PER_UAE_DAY = 5;

/** A referral code as the sign-up forms and links carry it (same shape the client keeps). */
export function isPlausibleReferralCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/**
 * Tell the referrer a referred account signed up (verified). Best effort, after commit. Capped
 * at REFERRAL_NOTIFICATIONS_PER_UAE_DAY per UAE day (counted from the notification rows); the
 * referral itself is recorded either way.
 */
export async function notifyReferrer(referrerId: string): Promise<void> {
  await storage
    .createCappedReferralNotification(
      {
        userId: referrerId,
        type: "referral",
        ...notificationCopy(
          "notification.referralSignup.title",
          "notification.referralSignup.message"
        ),
        priority: "normal",
        actionUrl: "/notifications",
      },
      dubaiDayRange(new Date()).start,
      REFERRAL_NOTIFICATIONS_PER_UAE_DAY
    )
    .catch(() => undefined);
}

/**
 * T-028: record a `pending` referral when a new account registers with `?ref=CODE`.
 *
 * The referee email comes from the account just created, never from the request. Unknown,
 * inactive or expired codes, self-referral and a repeat for the same account are skipped
 * quietly; this never throws, so a bad code can never fail registration. Reward amounts are
 * copied from the code exactly as `/api/referral/track-signup` does; crediting stays in
 * `recordReferralConversion`. T-029: the referral is `unverified` until the email is verified.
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

    // A brand-new account has not verified its email yet, so the row is stored as
    // `unverified` (not counted, no notification) until `activateReferralsOnVerification`.
    const recorded = await storage.recordReferralSignup({
      referralCodeId: referralCode.id,
      referrerId: referralCode.userId,
      refereeId: user.id,
      signupSource: "link",
      referrerRewardAmount: referralCode.referrerRewardValue ?? null,
      refereeRewardAmount: referralCode.refereeRewardValue ?? null,
    });
    if (!recorded?.created) return null;
    const { referral } = recorded;
    // A verified referee (OAuth with mailbox proof) is counted at once; tell the referrer now.
    if (referral.status === "pending") await notifyReferrer(referralCode.userId);
    return { referralId: referral.id };
  } catch (err) {
    log.warn({ err }, "referral capture at signup failed; registration continues");
    return null;
  }
}
