/** T-552: the SMTP Message-ID domain follows the configured sender. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { smtpFrom, smtpMessageId, smtpSenderAddress } from "../../server/outbox/providers";
import { parseSmtpDsn } from "../../server/outbox/webhooks";

const ID = "123e4567-e89b-12d3-a456-426614174000";
const KEYS = ["SMTP_FROM", "SMTP_USER"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("SMTP sender and Message-ID domain", () => {
  it("parses a display-name SMTP_FROM and passes From through", () => {
    process.env.SMTP_FROM = "Ticked <noreply@ticked.ae>";
    expect(smtpSenderAddress()).toBe("noreply@ticked.ae");
    expect(smtpFrom("Other")).toBe("Ticked <noreply@ticked.ae>");
    expect(smtpMessageId(ID)).toBe(`<outbox-${ID}@ticked.ae>`);
  });

  it("uses the domain of a different sender", () => {
    process.env.SMTP_FROM = "App <mailer@example.com>";
    expect(smtpSenderAddress()).toBe("mailer@example.com");
    expect(smtpMessageId(ID)).toBe(`<outbox-${ID}@example.com>`);
  });

  it("falls back to SMTP_USER", () => {
    process.env.SMTP_USER = "user@example.com";
    expect(smtpMessageId(ID)).toBe(`<outbox-${ID}@example.com>`);
  });

  it("falls back to ticked.ae when nothing is set", () => {
    expect(smtpSenderAddress()).toBe("noreply@ticked.ae");
    expect(smtpMessageId(ID)).toBe(`<outbox-${ID}@ticked.ae>`);
  });

  it("produces an id the bounce parser still recovers", () => {
    process.env.SMTP_FROM = "App <mailer@example.com>";
    const dsn = [
      "Action: failed",
      "Status: 5.1.1",
      `Original-Message-ID: ${smtpMessageId(ID)}`,
    ].join("\n");
    expect(parseSmtpDsn(dsn)?.outboxId).toBe(ID);
    expect(smtpMessageId(ID)).toMatch(/outbox-([0-9a-f-]{36})@/i);
  });
});
