/**
 * T-505: Gmail SMTP uses 5xx for its daily quota and for bad credentials, so those must retry
 * instead of killing the row; refused recipients stay permanent; the transport has timeouts.
 * nodemailer.createTransport is stubbed, so the real smtpTransport.send path runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sendMail, createTransport } = vi.hoisted(() => {
  const sendMail = vi.fn();
  return { sendMail, createTransport: vi.fn((_opts: unknown) => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ default: { createTransport } }));

import {
  EmailTransportError,
  SMTP_AUTH_RETRY_MS,
  SMTP_QUOTA_RETRY_MS,
  resolveTransport,
} from "../../server/outbox/providers";
import {
  MAX_THROTTLED_AGE_MS,
  planDeliveryFailure,
  shouldCaptureAuthFailure,
  resetAuthCaptureThrottle,
} from "../../server/outbox/outbox";

const ENV_KEYS = ["RESEND_API_KEY", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS"] as const;
const saved: Record<string, string | undefined> = {};

const message = {
  outboxId: "11111111-1111-1111-1111-111111111111",
  to: "someone@example.test",
  subject: "Hello",
  html: "<p>hi</p>",
  attachments: [],
};

function smtpError(responseCode: number | undefined, response: string, code?: string) {
  return Object.assign(new Error(response), { responseCode, response, code });
}

async function sendFailing(err: Error): Promise<EmailTransportError> {
  sendMail.mockRejectedValueOnce(err);
  const transport = resolveTransport()!;
  expect(transport.name).toBe("smtp");
  const thrown = await transport.send(message).then(
    () => null,
    (e) => e
  );
  expect(thrown).toBeInstanceOf(EmailTransportError);
  return thrown as EmailTransportError;
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.RESEND_API_KEY;
  process.env.SMTP_HOST = "smtp.gmail.com";
  process.env.SMTP_PORT = "465";
  process.env.SMTP_USER = "noreply@ticked.ae";
  process.env.SMTP_PASS = "app-password";
  sendMail.mockReset();
  createTransport.mockClear();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("SMTP transport options", () => {
  it("sets connect, greeting and socket timeouts and secure for port 465", async () => {
    sendMail.mockResolvedValueOnce({ messageId: "<m1>" });
    const out = await resolveTransport()!.send(message);
    expect(out.providerMessageId).toBe("<m1>");
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(createTransport.mock.calls[0][0]).toMatchObject({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
  });

  it("is not secure on port 587 and still has the timeouts", async () => {
    process.env.SMTP_PORT = "587";
    sendMail.mockResolvedValueOnce({ messageId: "<m2>" });
    await resolveTransport()!.send(message);
    expect(createTransport.mock.calls[0][0]).toMatchObject({
      port: 587,
      secure: false,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
  });
});

describe("SMTP error classification through the real send path", () => {
  it("550 5.4.5 daily quota is retryable and waits at least an hour", async () => {
    const e = await sendFailing(smtpError(550, "550-5.4.5 Daily user sending quota exceeded."));
    expect(e.permanent).toBe(false);
    expect(e.kind).toBe("quota");
    expect(e.retryAfterMs).toBeGreaterThanOrEqual(60 * 60 * 1000);
    expect(e.retryAfterMs).toBe(SMTP_QUOTA_RETRY_MS);
  });

  it("452 4.5.3 and rate-limit text are quota retries", async () => {
    expect((await sendFailing(smtpError(452, "452 4.5.3 Too many recipients"))).kind).toBe("quota");
    expect((await sendFailing(smtpError(421, "421 rate limit reached"))).kind).toBe("quota");
  });

  it("the 5.4.5 limit text without the word quota, and a 550 5.7.1 rate limit, are retryable", async () => {
    const limit = await sendFailing(smtpError(550, "550-5.4.5 Daily user sending limit exceeded"));
    expect(limit).toMatchObject({ permanent: false, kind: "quota" });
    const rate = await sendFailing(
      smtpError(550, "550 5.7.1 Our system has detected that this message is rate limited")
    );
    expect(rate).toMatchObject({ permanent: false });
    expect(rate.retryAfterMs).toBeGreaterThan(0);
  });

  it("mailboxWide is set for auth and the sender's daily cap, not for message-level throttles", async () => {
    expect((await sendFailing(smtpError(535, "535-5.7.8 not accepted"))).mailboxWide).toBe(true);
    expect(
      (await sendFailing(smtpError(550, "550-5.4.5 Daily user sending quota exceeded.")))
        .mailboxWide
    ).toBe(true);
    expect(
      (await sendFailing(smtpError(550, "550 Daily user sending limit exceeded"))).mailboxWide
    ).toBe(true);
    const bare452 = await sendFailing(smtpError(452, "452 4.2.2 recipient mailbox over quota"));
    expect(bare452).toMatchObject({ permanent: false, kind: "quota", mailboxWide: false });
    expect((await sendFailing(smtpError(452, "452 4.5.3 Too many recipients"))).mailboxWide).toBe(
      false
    );
    expect((await sendFailing(smtpError(421, "421 rate limit reached"))).mailboxWide).toBe(false);
  });

  it("a recipient mailbox quota (552 5.2.2) stays permanent", async () => {
    const e = await sendFailing(smtpError(552, "552 5.2.2 The recipient's mailbox quota exceeded"));
    expect(e.permanent).toBe(true);
    expect(e.retryAfterMs).toBeUndefined();
  });

  it("535 and 534 auth failures are retryable with a 15 minute wait", async () => {
    const e535 = await sendFailing(smtpError(535, "535-5.7.8 Username and Password not accepted"));
    expect(e535).toMatchObject({
      permanent: false,
      kind: "auth",
      retryAfterMs: SMTP_AUTH_RETRY_MS,
    });
    const e534 = await sendFailing(
      smtpError(534, "534-5.7.9 Application-specific password required")
    );
    expect(e534).toMatchObject({ permanent: false, kind: "auth" });
    const eauth = await sendFailing(smtpError(undefined, "Invalid login", "EAUTH"));
    expect(eauth).toMatchObject({ permanent: false, kind: "auth" });
    const e454 = await sendFailing(
      smtpError(454, "454 4.7.0 Too many login attempts, please try again later", "EAUTH")
    );
    expect(e454).toMatchObject({ permanent: false, kind: "auth" });
  });

  it("a rejected recipient (550 5.1.1) stays permanent", async () => {
    const e = await sendFailing(smtpError(550, "550-5.1.1 The email account does not exist"));
    expect(e.permanent).toBe(true);
    expect(e.retryAfterMs).toBeUndefined();
    expect((await sendFailing(smtpError(553, "553 5.1.3 bad address"))).permanent).toBe(true);
    expect((await sendFailing(smtpError(554, "554 5.7.1 rejected"))).permanent).toBe(true);
  });

  it("a network error with no responseCode, and a plain 4xx, are retryable without a long wait", async () => {
    const net = await sendFailing(smtpError(undefined, "connect ETIMEDOUT", "ETIMEDOUT"));
    expect(net).toMatchObject({ permanent: false });
    expect(net.retryAfterMs).toBeUndefined();
    const t = await sendFailing(smtpError(421, "421 4.3.0 service not available"));
    expect(t).toMatchObject({ permanent: false });
    expect(t.retryAfterMs).toBeUndefined();
  });
});

describe("planDeliveryFailure", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const fresh = new Date(now - 60_000);
  const quota = new EmailTransportError("quota", false, SMTP_QUOTA_RETRY_MS, "quota");

  it("a quota failure keeps the attempt count and waits at least the retry-after", () => {
    const plan = planDeliveryFailure({
      err: quota,
      previousAttempts: 5,
      maxAttempts: 6,
      createdAt: fresh,
      now,
    });
    expect(plan.dead).toBe(false);
    expect(plan.attempts).toBe(5);
    expect(plan.nextAttemptAt.getTime() - now).toBeGreaterThanOrEqual(SMTP_QUOTA_RETRY_MS);
  });

  it("backoff wins when it is longer than the retry-after", () => {
    const auth = new EmailTransportError("auth", false, SMTP_AUTH_RETRY_MS, "auth");
    const plan = planDeliveryFailure({
      err: new EmailTransportError("x", false, 1000),
      previousAttempts: 12,
      maxAttempts: 99,
      createdAt: fresh,
      now,
    });
    expect(plan.nextAttemptAt.getTime() - now).toBeGreaterThan(1000);
    expect(
      planDeliveryFailure({
        err: auth,
        previousAttempts: 0,
        maxAttempts: 6,
        createdAt: fresh,
        now,
      }).nextAttemptAt.getTime() - now
    ).toBe(SMTP_AUTH_RETRY_MS);
  });

  it("the age bound is per category: reset 1h, portal login 10 min, others 24h", () => {
    const base = { err: quota, previousAttempts: 0, maxAttempts: 6, createdAt: fresh, now };
    expect(planDeliveryFailure({ ...base, category: "auth" }).dead).toBe(true);
    expect(planDeliveryFailure({ ...base, category: "portal_login" }).dead).toBe(true);
    const authErr = new EmailTransportError("a", false, SMTP_AUTH_RETRY_MS, "auth");
    expect(planDeliveryFailure({ ...base, err: authErr, category: "portal_login" }).dead).toBe(
      true
    );
    expect(planDeliveryFailure({ ...base, err: authErr, category: "auth" }).dead).toBe(false);
    expect(planDeliveryFailure({ ...base, category: "security" }).dead).toBe(false);
    expect(planDeliveryFailure({ ...base, category: "invoice" }).dead).toBe(false);
  });

  it("a quota row older than 24 hours goes dead", () => {
    const old = new Date(now - MAX_THROTTLED_AGE_MS - 1000);
    const plan = planDeliveryFailure({
      err: quota,
      previousAttempts: 1,
      maxAttempts: 6,
      createdAt: old,
      now,
    });
    expect(plan.dead).toBe(true);
  });

  it("an ordinary failure still consumes an attempt and dies at max_attempts", () => {
    const plain = new EmailTransportError("net", false);
    const a = planDeliveryFailure({
      err: plain,
      previousAttempts: 2,
      maxAttempts: 6,
      createdAt: fresh,
      now,
    });
    expect(a).toMatchObject({ dead: false, attempts: 3 });
    const b = planDeliveryFailure({
      err: plain,
      previousAttempts: 5,
      maxAttempts: 6,
      createdAt: fresh,
      now,
    });
    expect(b.dead).toBe(true);
  });

  it("a permanent error is dead at once, and a non-transport error consumes an attempt", () => {
    expect(
      planDeliveryFailure({
        err: new EmailTransportError("no", true),
        previousAttempts: 0,
        maxAttempts: 6,
        createdAt: fresh,
        now,
      }).dead
    ).toBe(true);
    expect(
      planDeliveryFailure({
        err: new Error("x"),
        previousAttempts: 0,
        maxAttempts: 6,
        createdAt: fresh,
        now,
      })
    ).toMatchObject({ dead: false, attempts: 1 });
  });
});

describe("auth capture throttle", () => {
  it("allows one capture per hour", () => {
    resetAuthCaptureThrottle();
    const t = Date.now();
    expect(shouldCaptureAuthFailure(t)).toBe(true);
    expect(shouldCaptureAuthFailure(t + 59 * 60 * 1000)).toBe(false);
    expect(shouldCaptureAuthFailure(t + 61 * 60 * 1000)).toBe(true);
  });
});
