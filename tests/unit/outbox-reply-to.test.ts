/**
 * T-549: outbox email gets a default Reply-To (EMAIL_REPLY_TO, else the brand support address);
 * a caller-supplied value wins; the SMTP transport hands it to nodemailer.
 * enqueueEmail runs for real against a recording executor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sendMail, createTransport } = vi.hoisted(() => {
  const sendMail = vi.fn();
  return { sendMail, createTransport: vi.fn((_opts: unknown) => ({ sendMail })) };
});
vi.mock("nodemailer", () => ({ default: { createTransport } }));

import { enqueueEmail } from "../../server/outbox/outbox";
import { resolveTransport } from "../../server/outbox/providers";
import { MARKETING_BRAND } from "../../shared/marketing-brand";

const KEYS = ["EMAIL_REPLY_TO", "RESEND_API_KEY", "SMTP_HOST", "SMTP_USER", "SMTP_PASS"] as const;
const saved: Record<string, string | undefined> = {};

function recordingExecutor() {
  const inserted: Array<Record<string, unknown>> = [];
  const executor = {
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return {
          onConflictDoNothing: () => ({
            returning: async () => [{ id: "row-1", status: "queued", ...v }],
          }),
        };
      },
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(executor),
  };
  return { executor, inserted };
}

const base = { to: "a@example.test", subject: "S", html: "<p>x</p>" };

async function storedReplyTo(replyTo?: string | null): Promise<unknown> {
  const { executor, inserted } = recordingExecutor();
  await enqueueEmail({ ...base, replyTo }, executor as never);
  return inserted[0]?.replyTo;
}

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  delete process.env.EMAIL_REPLY_TO;
  process.env.SMTP_HOST = "smtp.example.test";
  process.env.SMTP_USER = "noreply@example.test";
  process.env.SMTP_PASS = "pw";
  delete process.env.RESEND_API_KEY;
  sendMail.mockReset();
  sendMail.mockResolvedValue({ messageId: "m1" });
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("outbox default reply-to", () => {
  it("falls back to the brand support address", async () => {
    expect(await storedReplyTo()).toBe(MARKETING_BRAND.supportEmail);
    expect(await storedReplyTo("  ")).toBe(MARKETING_BRAND.supportEmail);
  });

  it("uses EMAIL_REPLY_TO when set", async () => {
    process.env.EMAIL_REPLY_TO = "help@example.test";
    expect(await storedReplyTo(undefined)).toBe("help@example.test");
  });

  it("stores no reply-to when the caller passes null", async () => {
    process.env.EMAIL_REPLY_TO = "help@example.test";
    expect(await storedReplyTo(null)).toBeNull();
  });

  it("lets the caller's value win", async () => {
    process.env.EMAIL_REPLY_TO = "help@example.test";
    expect(await storedReplyTo("firm@example.test")).toBe("firm@example.test");
  });

  it("passes the stored reply-to to the SMTP transport", async () => {
    const transport = resolveTransport()!;
    await transport.send({
      outboxId: "11111111-1111-1111-1111-111111111111",
      to: "a@example.test",
      subject: "S",
      html: "<p>x</p>",
      replyTo: MARKETING_BRAND.supportEmail,
      attachments: [],
    });
    expect(sendMail.mock.calls[0][0].replyTo).toBe(MARKETING_BRAND.supportEmail);
  });
});
