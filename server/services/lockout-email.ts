/**
 * Account-lockout notification email (T-279). Copy depends on which flow tripped the lock:
 * only the `login` surface pauses sign-in; `change-password` pauses password confirmation and
 * `mfa` pauses two-factor code checks. Language follows the user's company locale (en | ar);
 * a user with no company gets the bilingual layout. Sending goes through `sendEmail`
 * (the durable outbox); no secrets or tokens are in the message.
 */
import { PRODUCT_NAME } from "../../shared/product-brand";
import { storage } from "../storage";
import { sendEmail, type SendEmailResult } from "./email.service";
import type { EmailLanguage } from "./email-layout";
import { buildCustomerEmail, type BuiltEmail } from "./customer-emails";

export type LockoutSurface = "login" | "change-password" | "mfa";

const COPY = {
  login: {
    subject: {
      en: "Failed sign-in attempts on your account",
      ar: "محاولات تسجيل دخول فاشلة على حسابك",
    },
    en: "We paused sign-in to your account after several failed password attempts.",
    ar: "أوقفنا تسجيل الدخول إلى حسابك بعد عدة محاولات فاشلة لإدخال كلمة المرور.",
  },
  "change-password": {
    subject: {
      en: "Failed password confirmations on your account",
      ar: "محاولات فاشلة لتأكيد كلمة المرور على حسابك",
    },
    en: "We paused password confirmation on your account after several wrong passwords. Signing in is not affected.",
    ar: "أوقفنا التحقق من كلمة المرور على حسابك بعد عدة محاولات خاطئة. تسجيل الدخول غير متأثر.",
  },
  mfa: {
    subject: {
      en: "Failed two-factor codes on your account",
      ar: "رموز مصادقة ثنائية خاطئة على حسابك",
    },
    en: "We paused two-factor code checks on your account after several wrong codes.",
    ar: "أوقفنا التحقق من رموز المصادقة الثنائية على حسابك بعد عدة رموز خاطئة.",
  },
} as const;

export function buildLockoutEmail(
  surface: LockoutSurface,
  minutes: number,
  language: EmailLanguage
): BuiltEmail {
  const c = COPY[surface];
  return buildCustomerEmail(
    {
      brandName: PRODUCT_NAME,
      footer: PRODUCT_NAME,
      heading: c.subject,
      paragraphs: {
        en: [
          c.en,
          `Try again in about ${minutes} minute(s). If this was not you, reset your password now.`,
        ],
        ar: [
          c.ar,
          `يمكنكم المحاولة مجددًا بعد نحو ${minutes} دقيقة. إذا لم تكونوا أنتم، فأعيدوا تعيين كلمة المرور الآن.`,
        ],
      },
    },
    language,
    c.subject
  );
}

/**
 * The user's language: "en" or "ar" only when every company of the user has that same locale
 * (the company list is unordered and includes firm grants, so no single company decides);
 * otherwise (mixed locales, no company, lookup failure) the bilingual layout.
 */
export async function lockoutEmailLanguage(userId: string): Promise<EmailLanguage> {
  try {
    const companies = await storage.getCompaniesByUserId(userId);
    const locales = new Set(companies.map((c) => (c as { locale?: string }).locale));
    if (locales.size === 1) {
      const [locale] = locales;
      if (locale === "ar" || locale === "en") return locale;
    }
  } catch {
    // fall through to the bilingual layout
  }
  return "bilingual";
}

export async function sendLockoutEmail(
  user: { id: string; email: string },
  surface: LockoutSurface,
  minutes: number
): Promise<SendEmailResult> {
  const built = buildLockoutEmail(surface, minutes, await lockoutEmailLanguage(user.id));
  return sendEmail(user.email, built.subject, built.text, {
    html: built.html,
    category: "security",
    sensitive: true,
  });
}
