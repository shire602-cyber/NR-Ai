/**
 * Email transport adapters behind the outbox (W4-D, R16-08).
 *
 * Provider choice is read from process.env at call time (Resend preferred, then SMTP), so a
 * deployment that only configures Resend is a working email deployment. Tests inject a transport
 * with setEmailTransportOverride().
 *
 * A transport never decides status: it returns a provider message id or throws an
 * EmailTransportError (permanent = do not retry, e.g. a rejected recipient).
 */
import nodemailer from "nodemailer";
import { Resend } from "resend";

export type EmailProviderName = "resend" | "smtp" | "test";

export interface OutgoingAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}

export interface OutgoingEmail {
  outboxId: string;
  to: string;
  cc?: string | null;
  replyTo?: string | null;
  fromName?: string | null;
  subject: string;
  html: string;
  text?: string | null;
  attachments: OutgoingAttachment[];
}

export interface EmailTransport {
  name: EmailProviderName;
  send(message: OutgoingEmail): Promise<{ providerMessageId: string | null }>;
}

/** Why a transient failure needs a long wait: the mailbox quota or its credentials. */
export type EmailTransportFailureKind = "quota" | "auth";

export class EmailTransportError extends Error {
  constructor(
    message: string,
    public readonly permanent: boolean,
    /** Minimum wait before the next try; set for quota/auth failures that backoff alone is too short for. */
    public readonly retryAfterMs?: number,
    public readonly kind?: EmailTransportFailureKind,
    /**
     * The failure is the sender mailbox's (credentials, daily sending cap), so every other message
     * would fail too. Message-level throttles (a bare 452, "rate limit") are not.
     */
    public readonly mailboxWide: boolean = kind === "auth"
  ) {
    super(message);
    this.name = "EmailTransportError";
  }
}

const env = (name: string): string | undefined => {
  const v = process.env[name];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

export function hasResendConfigLive(): boolean {
  return !!env("RESEND_API_KEY");
}

export function hasSmtpConfigLive(): boolean {
  return !!(env("SMTP_HOST") && env("SMTP_USER") && env("SMTP_PASS"));
}

let override: EmailTransport | null = null;

/** Tests only: route every delivery through `transport` (null restores real providers). */
export function setEmailTransportOverride(transport: EmailTransport | null): void {
  override = transport;
}

export function activeProviderName(): EmailProviderName | null {
  if (override) return override.name;
  if (hasResendConfigLive()) return "resend";
  if (hasSmtpConfigLive()) return "smtp";
  return null;
}

function resendFrom(fromName?: string | null): string {
  const configured = env("RESEND_FROM");
  if (configured) return configured;
  const name = (fromName || "Ticked").replace(/[<>"\r\n]/g, "").slice(0, 80);
  return `${name} <noreply@ticked.ae>`;
}

/** Bare sender address: parsed from SMTP_FROM (may be `Name <a@b>`), else SMTP_USER, else the default. */
export function smtpSenderAddress(): string {
  const raw = env("SMTP_FROM") || env("SMTP_USER") || "";
  const bracketed = raw.match(/<([^<>\s]+@[^<>\s]+)>/)?.[1];
  const candidate = bracketed ?? raw;
  return /^[^<>\s@]+@[^<>\s@]+$/.test(candidate) ? candidate : "noreply@ticked.ae";
}

/** Message-ID domain follows the sender so it matches the From domain. */
export function smtpMessageId(outboxId: string): string {
  return `<outbox-${outboxId}@${smtpSenderAddress().split("@")[1]}>`;
}

export function smtpFrom(fromName?: string | null): string {
  const address = env("SMTP_FROM") || env("SMTP_USER") || "noreply@ticked.ae";
  if (address.includes("<") || !fromName) return address;
  const name = fromName.replace(/[<>"\r\n]/g, "").slice(0, 80);
  return `"${name}" <${address}>`;
}

export const SMTP_QUOTA_RETRY_MS = 60 * 60 * 1000;
export const SMTP_AUTH_RETRY_MS = 15 * 60 * 1000;

/**
 * Gmail answers quota and auth failures with 5xx codes, but they are not the message's fault: the
 * same message succeeds once the quota resets or the app password is fixed. Only a refused
 * recipient or content is permanent. `response` is the server text; it can embed the address, so
 * it is only read here, never stored or logged.
 */
export function classifySmtpError(err: {
  responseCode?: number;
  code?: string;
  response?: string;
  message?: string;
}): {
  permanent: boolean;
  retryAfterMs?: number;
  kind?: EmailTransportFailureKind;
  mailboxWide?: boolean;
} {
  const code = typeof err.responseCode === "number" ? err.responseCode : undefined;
  const text = `${err.response ?? ""} ${err.message ?? ""}`;
  if (/\b5\.4\.5\b/.test(text) || /sending\s+(quota|limit)\s+exceeded/i.test(text)) {
    return {
      permanent: false,
      retryAfterMs: SMTP_QUOTA_RETRY_MS,
      kind: "quota",
      mailboxWide: true,
    };
  }
  if (
    code === 452 ||
    /\b(5\.4\.5|4\.5\.3)\b/.test(text) ||
    /rate limit/i.test(text) ||
    // "quota exceeded" on a 5xx can be the recipient's mailbox (552 5.2.2): that stays permanent.
    ((code === undefined || code < 500) && /quota exceeded/i.test(text))
  ) {
    return {
      permanent: false,
      retryAfterMs: SMTP_QUOTA_RETRY_MS,
      kind: "quota",
      mailboxWide: false,
    };
  }
  if (
    code === 535 ||
    code === 534 ||
    err.code === "EAUTH" ||
    (code === 454 && /\b5\.7\.\d+\b/.test(text))
  ) {
    return {
      permanent: false,
      retryAfterMs: SMTP_AUTH_RETRY_MS,
      kind: "auth",
      mailboxWide: true,
    };
  }
  if (code !== undefined && code >= 500) return { permanent: true };
  return { permanent: false };
}

const resendTransport: EmailTransport = {
  name: "resend",
  async send(m) {
    const resend = new Resend(env("RESEND_API_KEY")!);
    const { data, error } = await resend.emails.send({
      from: resendFrom(m.fromName),
      to: m.to,
      ...(m.cc ? { cc: m.cc } : {}),
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      subject: m.subject,
      html: m.html,
      ...(m.text ? { text: m.text } : {}),
      headers: { "X-Muhasib-Outbox-Id": m.outboxId },
      attachments: m.attachments.map((a) => ({
        filename: a.filename,
        content: a.content,
        contentType: a.contentType,
      })),
    });
    if (error) {
      const status = (error as { statusCode?: number }).statusCode ?? 0;
      // 4xx other than rate limiting means the message itself was refused.
      const permanent = status >= 400 && status < 500 && status !== 429;
      throw new EmailTransportError(error.message || "Resend rejected the message", permanent);
    }
    return { providerMessageId: data?.id ?? null };
  },
};

const smtpTransport: EmailTransport = {
  name: "smtp",
  async send(m) {
    const port = Number(env("SMTP_PORT") ?? 587);
    const transporter = nodemailer.createTransport({
      host: env("SMTP_HOST")!,
      port,
      secure: port === 465,
      // nodemailer's defaults (2 min connect, 10 min socket) would hold the row's lock and stall the scan.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      auth: { user: env("SMTP_USER")!, pass: env("SMTP_PASS")! },
    });
    const messageId = smtpMessageId(m.outboxId);
    try {
      const info = await transporter.sendMail({
        from: smtpFrom(m.fromName),
        to: m.to,
        ...(m.cc ? { cc: m.cc } : {}),
        ...(m.replyTo ? { replyTo: m.replyTo } : {}),
        subject: m.subject,
        html: m.html,
        ...(m.text ? { text: m.text } : {}),
        messageId,
        headers: { "X-Muhasib-Outbox-Id": m.outboxId },
        attachments: m.attachments.map((a) => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType,
        })),
      });
      return { providerMessageId: info.messageId || messageId };
    } catch (err) {
      const e = err as {
        responseCode?: number;
        code?: string;
        response?: string;
        message?: string;
      };
      const c = classifySmtpError(e);
      throw new EmailTransportError(
        e.message || "SMTP send failed",
        c.permanent,
        c.retryAfterMs,
        c.kind,
        c.mailboxWide
      );
    }
  },
};

/** The transport to use now, or null when no provider is configured. */
export function resolveTransport(): EmailTransport | null {
  if (override) return override;
  if (hasResendConfigLive()) return resendTransport;
  if (hasSmtpConfigLive()) return smtpTransport;
  return null;
}
