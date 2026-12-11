import { z } from "zod";
import { parseDisabledFeatures } from "../../shared/pilot-exclusions";
import { tokenEncryptionKeyConfigured } from "../services/secret-vault";

/**
 * Environment variable validation schema.
 * Validates all required and optional env vars at startup.
 * If validation fails, the server will NOT start.
 */
/** Built-in AI monthly cap defaults (0 would mean unlimited); also the fallback when env is unreadable. */
export const AI_CAP_DEFAULTS = {
  companyTokens: 5_000_000,
  companyCostUsd: 100,
  userTokens: 500_000,
  userCostUsd: 10,
} as const;

const sameSiteSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.toLowerCase() : value),
  z.enum(["strict", "lax", "none"]).optional()
);

const envSchema = z.object({
  // === Required ===
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),

  // === Server ===
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.string().transform(Number).pipe(z.number().int().min(1).max(65535)).default(5000),
  FRONTEND_URL: z.string().url().optional(),
  CORS_ORIGIN: z.string().optional(),
  AUTH_COOKIE_SAMESITE: sameSiteSchema,
  AUTH_PUBLIC_URL: z.string().url().optional(),

  // === Social login / OpenID Connect ===
  OAUTH_GOOGLE_CLIENT_ID: z.string().optional(),
  OAUTH_GOOGLE_CLIENT_SECRET: z.string().optional(),
  OAUTH_MICROSOFT_CLIENT_ID: z.string().optional(),
  OAUTH_MICROSOFT_CLIENT_SECRET: z.string().optional(),

  // === AI / OpenAI ===
  OPENAI_API_KEY: z.string().optional(),
  // Per-request timeout for OpenAI text calls (ms); capped at 60000 by the client factory.
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().max(60000).optional(),
  // Legacy single-model override. Prefer the per-task variables below (R05-21); when set it
  // only applies to tasks that have no explicit AI_MODEL_<TASK> value.
  AI_MODEL: z.string().optional(),
  AI_MODEL_CATEGORIZE: z.string().optional(), // small/cheap model for categorisation
  AI_MODEL_OCR: z.string().optional(), // vision model for receipt extraction
  AI_MODEL_ADVISORY: z.string().optional(), // strong model for CFO advice / forecasting
  AI_MODEL_NL: z.string().optional(), // natural-language assistant / gateway
  // Default per-company monthly metering caps (R05-26); rows in ai_usage_limits override.
  // Cost cap precedence (T-719): row > plan aiCostCapUsdPerMonth > this value > built-in default,
  // so AI_MONTHLY_COST_CAP_USD is the fallback for companies without a plan figure.
  // 0 = unlimited (operator choice). Blank = default. Invalid stops boot (T-285).
  AI_MONTHLY_TOKEN_CAP: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().min(0).default(AI_CAP_DEFAULTS.companyTokens)
  ),
  AI_MONTHLY_COST_CAP_USD: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().min(0).default(AI_CAP_DEFAULTS.companyCostUsd)
  ),
  // Per-user monthly caps for company-less AI use (T-253/T-265); 0 = unlimited. Blank = default.
  AI_USER_MONTHLY_TOKEN_CAP: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().min(0).default(AI_CAP_DEFAULTS.userTokens)
  ),
  AI_USER_MONTHLY_COST_CAP_USD: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().min(0).default(AI_CAP_DEFAULTS.userCostUsd)
  ),
  // Mask personal names, TRNs, IBANs, emails and phones before text prompts leave the server
  // (R17-26). ON by default; only the literal "false" disables it (logs a boot warning).
  AI_REDACT_PII: z.enum(["true", "false"]).optional(),

  // === Support contact surfaced in AI prompts (optional) ===
  SUPPORT_CONTACT_NAME: z.string().optional(),
  SUPPORT_CONTACT_PHONE: z.string().optional(),

  // === AI / Anthropic (used for OCR vision if set) ===
  ANTHROPIC_API_KEY: z.string().optional(),
  // Chat provider when both keys exist (default: OpenAI if its key is usable, else Anthropic).
  AI_PROVIDER: z.string().optional(),

  // === Google Sheets Integration ===
  GOOGLE_SERVICE_ACCOUNT_EMAIL: z.string().email().optional(),
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: z.string().optional(),
  // OR OAuth2 flow:
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),

  // === Stripe Billing ===
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_PRICE_STARTER_MONTHLY: z.string().optional(),
  STRIPE_PRICE_STARTER_YEARLY: z.string().optional(),
  STRIPE_PRICE_PROFESSIONAL_MONTHLY: z.string().optional(),
  STRIPE_PRICE_PROFESSIONAL_YEARLY: z.string().optional(),
  STRIPE_PRICE_ENTERPRISE_MONTHLY: z.string().optional(),
  STRIPE_PRICE_ENTERPRISE_YEARLY: z.string().optional(),
  STRIPE_PRICE_EINVOICE_YEARLY: z.string().optional(),

  // === Web Push (VAPID) ===
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),

  // === Logging ===
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  // === Database / migrations ===
  AUTO_MIGRATE_ON_BOOT: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // T-320: comma list of features this deployment keeps out of reach (UI and API). Blank = none.
  // Unknown ids stop boot. See shared/pilot-exclusions.ts and docs/platform-rules.md.
  DISABLED_FEATURES: z
    .string()
    .optional()
    .superRefine((v, ctx) => {
      try {
        parseDisabledFeatures(v);
      } catch (e) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      }
    }),

  // === Background jobs ===
  // On by default. Only the exact value "false" stops the cron scheduler and the
  // outbox pollers (staging sets it so Railway can sleep the idle service).
  BACKGROUND_JOBS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== "false"),

  // === Email / SMTP (optional — features gracefully degrade if not set) ===
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().transform(Number).pipe(z.number().int().min(1).max(65535)).optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),

  // Default Reply-To for outbox email whose caller gives none (default: the brand support address).
  EMAIL_REPLY_TO: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().email("EMAIL_REPLY_TO must be an email address").max(254).optional()
  ),

  // === Email / Resend (preferred over SMTP when set) ===
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM: z.string().optional(),

  // === Support inbox (optional; defaults to the brand support address) ===
  // Where callback requests, public enquiries and signed-in feedback notifications go.
  SUPPORT_INBOX_EMAIL: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().email("SUPPORT_INBOX_EMAIL must be an email address").max(254).optional()
  ),

  // === Operator alerts (P08) ===
  // Comma-separated operator addresses that receive an email (through the durable outbox) when
  // the app captures a 5xx, an unhandled error or a failed job. Blank = alerting off.
  OPS_ALERT_EMAIL: z
    .string()
    .optional()
    .refine(
      (v) =>
        !v ||
        v
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean)
          .every((a) => z.string().email().safeParse(a).success),
      { message: "OPS_ALERT_EMAIL must be a comma-separated list of email addresses" }
    ),

  // === Google Sheets (shared platform credential, OFF by default) ===
  // The connector uses one platform credential for every tenant. Only "true" turns it on (T-338).
  GOOGLE_SHEETS_SHARED_CREDENTIAL_ACK: z.enum(["true", "false"]).optional(),

  // === Email document intake (firm-internal pilot — OFF by default) ===
  // Feature flag gating the whole intake feature; only "true" enables it.
  EMAIL_INTAKE_ENABLED: z.enum(["true", "false"]).optional(),
  // Which mailbox adapter to use once one is implemented (gmail | imap |
  // inbound). Unset/"unconfigured" → the no-op source (no mailbox connected).
  EMAIL_INTAKE_PROVIDER: z.string().optional(),
  // HMAC secret for the inbound-webhook adapter (Mailgun/Postmark/etc.). When
  // set, POST /api/webhooks/email-intake verifies the provider signature.
  EMAIL_INTAKE_WEBHOOK_SECRET: z.string().optional(),

  // === Object storage for receipt images (S3-compatible: R2 / AWS S3 / etc.) ===
  // When S3_BUCKET is set, receipt images are stored durably in object storage
  // instead of the (ephemeral) local disk — required on Railway and on Vercel.
  S3_BUCKET: z.string().optional(),
  S3_ENDPOINT: z.string().optional(), // R2: https://<account>.r2.cloudflarestorage.com; AWS: leave unset
  S3_REGION: z.string().optional(), // R2: "auto"; AWS: e.g. "me-central-1"
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  // Vercel Blob (native to a Vercel stack). When set, used in preference to S3.
  BLOB_READ_WRITE_TOKEN: z.string().optional(),
  // Production refuses to boot on local-disk receipt storage unless this is "true" (R05-07).
  ALLOW_LOCAL_STORAGE: z.enum(["true", "false"]).optional(),
  // Per-company receipt storage quota in MB (R05-20). Default 2048.
  COMPANY_STORAGE_QUOTA_MB: z.coerce.number().int().min(1).optional(),
  // Optional ClamAV daemon for upload scanning (R05-20). Unset => scanning reports requires_external.
  CLAMAV_HOST: z.string().optional(),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).optional(),

  // === Session store ===
  // When set, Express sessions are persisted in Redis so they survive
  // deploys and can be shared across replicas. When unset, the server
  // falls back to an in-process MemoryStore (fine for single-instance
  // development, sessions are lost on every restart in production).
  REDIS_URL: z.string().url().optional(),
});

/** Placeholder fragments shipped in .env.example; a production secret containing one is rejected. */
const SECRET_PLACEHOLDER_FRAGMENTS: Record<string, string[]> = {
  SESSION_SECRET: ["your-session-secret", "at-least-32-characters"],
  JWT_SECRET: ["your-jwt-secret", "at-least-32-characters"],
  TOKEN_ENCRYPTION_KEY: ["your-token-encryption-key", "at-least-32-characters"],
};
const MIN_DISTINCT_SECRET_CHARS = 10;
/** Common weak words a production secret must not contain (case-insensitive). */
const WEAK_SECRET_WORDS = [
  "changeme",
  "password",
  "secret",
  "example",
  "placeholder",
  "default",
  "test1234",
  "qwerty",
];

/**
 * Why a production secret is too weak, or null when acceptable. The value is never echoed.
 * Rules: not a .env.example placeholder, at least 10 distinct characters, not one short pattern
 * (up to 16 characters) repeated, no common weak word (changeme, password, secret, ...).
 */
export function describeWeakSecret(name: string, value: string): string | null {
  const lower = value.toLowerCase();
  const fragments = SECRET_PLACEHOLDER_FRAGMENTS[name] ?? [];
  if (fragments.some((f) => lower.includes(f))) {
    return "is the .env.example placeholder (or contains it)";
  }
  if (new Set(value).size < MIN_DISTINCT_SECRET_CHARS) {
    return `has fewer than ${MIN_DISTINCT_SECRET_CHARS} distinct characters`;
  }
  if (/^(.{1,16}?)\1+$/s.test(value)) {
    return "is a short pattern repeated";
  }
  const word = WEAK_SECRET_WORDS.find((w) => lower.includes(w));
  if (word) return "contains a common weak word";
  return null;
}

/** Production-only strength problems for SESSION_SECRET, JWT_SECRET and TOKEN_ENCRYPTION_KEY. */
export function productionSecretProblems(source: NodeJS.ProcessEnv = process.env): string[] {
  const problems: string[] = [];
  const hint = "generate one with: openssl rand -base64 48";
  const values: Record<string, string | undefined> = {
    SESSION_SECRET: source.SESSION_SECRET,
    JWT_SECRET: source.JWT_SECRET,
    TOKEN_ENCRYPTION_KEY: source.TOKEN_ENCRYPTION_KEY?.trim() || undefined,
  };
  for (const [name, value] of Object.entries(values)) {
    if (!value) continue;
    // A TOKEN_ENCRYPTION_KEY under 32 chars is reported separately as unusable (warning below).
    if (name === "TOKEN_ENCRYPTION_KEY" && value.length < 32) continue;
    const weak = describeWeakSecret(name, value);
    if (weak) problems.push(`  ${name}: ${weak}; ${hint}`);
  }
  const names = Object.keys(values);
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = values[names[i]];
      const b = values[names[j]];
      if (a && b && a === b) {
        problems.push(
          `  ${names[j]}: must differ from ${names[i]}; ${hint} for each secret separately`
        );
      }
    }
  }
  return problems;
}

export type Env = z.infer<typeof envSchema>;

let _env: Env | null = null;

// === R4-04 production CAPTCHA + Stripe webhook boot checks (begin) ===
/**
 * Production boot problems for signup CAPTCHA and Stripe webhooks. Exported for tests; also emits
 * the loud warning when CAPTCHA is deliberately disabled via CAPTCHA_DISABLED_ACK=true.
 */
export function productionCaptchaAndStripeProblems(
  e: Record<string, string | undefined>,
  warn: (msg: string) => void = (m) => process.stderr.write(m)
): string[] {
  const problems: string[] = [];
  const has = (k: string) => !!e[k]?.trim();
  if (e.CAPTCHA_DISABLED_ACK?.trim().toLowerCase() === "true") {
    warn(
      "WARNING: CAPTCHA_DISABLED_ACK=true. Signup, password reset and public enquiry forms run WITHOUT bot protection. Use only for self-hosted/on-prem installs behind other controls.\n"
    );
  } else {
    if (!has("TURNSTILE_SECRET_KEY")) {
      problems.push(
        "  TURNSTILE_SECRET_KEY: required in production (signup CAPTCHA fails closed). Set it, or set CAPTCHA_DISABLED_ACK=true to run without CAPTCHA (self-hosted only)"
      );
    }
    if (!has("TURNSTILE_SITE_KEY")) {
      problems.push(
        "  TURNSTILE_SITE_KEY: required in production (public widget key; without it the signup form cannot render the CAPTCHA). Or set CAPTCHA_DISABLED_ACK=true (self-hosted only)"
      );
    }
  }
  if (has("STRIPE_SECRET_KEY")) {
    if (!has("STRIPE_WEBHOOK_SECRET")) {
      problems.push(
        "  STRIPE_WEBHOOK_SECRET: required in production when STRIPE_SECRET_KEY is set (otherwise every Stripe webhook is rejected and paid customers are never activated)"
      );
    }
    const invoicePayments = ["true", "1"].includes(
      (e.INVOICE_PAYMENTS_ENABLED ?? "").trim().toLowerCase()
    );
    if (invoicePayments && !has("STRIPE_INVOICE_WEBHOOK_SECRET") && !has("STRIPE_WEBHOOK_SECRET")) {
      problems.push(
        "  STRIPE_INVOICE_WEBHOOK_SECRET: required when INVOICE_PAYMENTS_ENABLED is on and STRIPE_SECRET_KEY is set"
      );
    }
  }
  return problems;
}
// === R4-04 production CAPTCHA + Stripe webhook boot checks (end) ===

/**
 * Validate and parse environment variables.
 * Call once at startup. Throws if validation fails.
 */
export function validateEnv(options: { scope?: "server" | "migrate" } = {}): Env {
  // The release-phase migration process never serves HTTP, so it only needs the schema-level
  // variables. FRONTEND_URL and Redis are web-server boot requirements ("server" is the default).
  const scope = options.scope ?? "server";
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const errors = result.error.flatten().fieldErrors;
    const errorMessages = Object.entries(errors)
      .map(([key, msgs]) => `  ${key}: ${(msgs || []).join(", ")}`)
      .join("\n");

    process.stderr.write(`\nEnvironment validation failed:\n\n${errorMessages}\n\n`);
    process.stderr.write("Please check your .env file or environment variables.\n");
    process.exit(1);
  }

  // VERCEL=1 is treated as production by the throttle (redis-throttle.ts).
  const isProd = result.data.NODE_ENV === "production" || process.env.VERCEL === "1";
  if (isProd && scope === "server") {
    const problems: string[] = productionSecretProblems();
    if (!process.env.FRONTEND_URL?.trim()) {
      problems.push(
        "  FRONTEND_URL: required in production (without it every asset request is rejected with 403 ORIGIN_NOT_ALLOWED)"
      );
    }
    const hasUpstash =
      !!process.env.UPSTASH_REDIS_REST_URL?.trim() &&
      !!process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
    if (!hasUpstash && !process.env.REDIS_URL?.trim()) {
      problems.push(
        "  REDIS_URL or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN: required in production (shared rate limiting)"
      );
    }
    // === R4-04 production CAPTCHA + Stripe webhook boot checks (begin) ===
    problems.push(...productionCaptchaAndStripeProblems(process.env));
    // === R4-04 production CAPTCHA + Stripe webhook boot checks (end) ===
    if (problems.length > 0) {
      const list = problems.join(String.fromCharCode(10));
      process.stderr.write(`\nProduction environment validation failed:\n\n${list}\n\n`);
      process.exit(1);
    }
    if (!tokenEncryptionKeyConfigured()) {
      const tooShort = !!process.env.TOKEN_ENCRYPTION_KEY;
      process.stderr.write(
        tooShort
          ? "WARNING: TOKEN_ENCRYPTION_KEY is set but shorter than 32 characters, so it is unusable and secret-vault encryption will fail. Set a random 32+ character key.\n"
          : "WARNING: TOKEN_ENCRYPTION_KEY is unset. The secret vault is encrypting integration and backup secrets with a key derived from SESSION_SECRET. Set a random 32+ character TOKEN_ENCRYPTION_KEY before customers connect integrations. Even after it is set, do not rotate SESSION_SECRET until secrets written under the fallback have been re-encrypted: they stay readable only through SESSION_SECRET.\n"
      );
    }
    if (!process.env.AUTH_PUBLIC_URL?.trim()) {
      process.stderr.write(
        "WARNING: AUTH_PUBLIC_URL is unset. Auth links (verification, password reset) may use the wrong public origin.\n"
      );
    }
  }

  _env = result.data;
  return result.data;
}

/**
 * Get validated environment.
 * Auto-validates on first call (lazy initialization).
 * This prevents module evaluation ordering issues in bundled builds.
 */
export function getEnv(): Env {
  if (!_env) {
    validateEnv();
  }
  return _env!;
}

/**
 * Check if we're in production mode.
 */
export function isProduction(): boolean {
  return getEnv().NODE_ENV === "production";
}

/**
 * Whether dev-only credential exposure (e.g. the forgot-password `devResetUrl`) is allowed.
 * Explicit allowlist read from the raw process env: the schema defaults an unset NODE_ENV to
 * "development", which must not count, and any other value (staging, typos) is denied.
 */
export function isDevCredentialExposureAllowed(): boolean {
  const raw = process.env.NODE_ENV;
  return raw === "development" || raw === "test";
}

/**
 * Check if we're in development mode.
 */
export function isDevelopment(): boolean {
  return getEnv().NODE_ENV === "development";
}

/**
 * Check if we're in test mode.
 */
export function isTest(): boolean {
  return getEnv().NODE_ENV === "test";
}
