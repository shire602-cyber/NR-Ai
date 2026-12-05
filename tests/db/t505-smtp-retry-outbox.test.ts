/**
 * T-505: a Gmail quota/auth failure leaves the row retrying with its attempt count intact and a
 * long wait; the same failure on a row older than 24 hours is dead. Auth failures are captured
 * to monitoring at most once an hour, with no SMTP code or address in the context.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

vi.mock("../../server/services/monitoring", async (orig) => ({
  ...(await orig<typeof import("../../server/services/monitoring")>()),
  captureException: vi.fn(),
}));

const h = useHarness();
const ADDRESS = "secret.recipient@example.test";

async function queuedRow(opts: { attempts?: number; ageHours?: number } = {}) {
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO email_outbox (to_address, subject, html, category, status, max_attempts, attempts,
                               next_attempt_at, created_at)
     VALUES ($1, 'T505', '<p>body</p>', 'verification', 'queued', 6, $2,
             now() AT TIME ZONE 'UTC',
             (now() AT TIME ZONE 'UTC') - make_interval(hours => $3::int))
     RETURNING id`,
    [ADDRESS, opts.attempts ?? 0, opts.ageHours ?? 0]
  );
  return row.id;
}

async function failWith(kind: "quota" | "auth") {
  const {
    EmailTransportError,
    setEmailTransportOverride,
    SMTP_QUOTA_RETRY_MS,
    SMTP_AUTH_RETRY_MS,
  } = await import("../../server/outbox/providers");
  setEmailTransportOverride({
    name: "test",
    send: async () => {
      throw new EmailTransportError(
        `550 5.4.5 ${ADDRESS}`,
        false,
        kind === "quota" ? SMTP_QUOTA_RETRY_MS : SMTP_AUTH_RETRY_MS,
        kind
      );
    },
  } as any);
}

describe("T-505 SMTP quota and auth retry", () => {
  beforeEach(async () => {
    const { captureException } = await import("../../server/services/monitoring");
    vi.mocked(captureException).mockClear();
    const { resetAuthCaptureThrottle } = await import("../../server/outbox/outbox");
    resetAuthCaptureThrottle();
  });

  it("quota keeps attempts, waits an hour, and does not go dead at max_attempts", async () => {
    const { deliverOutboxMessage } = await import("../../server/outbox");
    await failWith("quota");
    const before = Date.now();
    const result = await deliverOutboxMessage(await queuedRow({ attempts: 5 }));
    expect(result?.status).toBe("retrying");
    const [row] = await h.sql<{ attempts: number; next_attempt_at: Date }>(
      `SELECT attempts, next_attempt_at FROM email_outbox WHERE id = $1`,
      [result!.id]
    );
    expect(row.attempts).toBe(5);
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThanOrEqual(before + 59 * 60 * 1000);
  });

  it("a quota row older than 24 hours is dead", async () => {
    const { deliverOutboxMessage } = await import("../../server/outbox");
    await failWith("quota");
    const result = await deliverOutboxMessage(await queuedRow({ ageHours: 25 }));
    expect(result?.status).toBe("dead");
  });

  it("auth failures are captured once per hour without the code or address", async () => {
    const { deliverOutboxMessage } = await import("../../server/outbox");
    const { captureException } = await import("../../server/services/monitoring");
    await failWith("auth");
    const first = await deliverOutboxMessage(await queuedRow());
    const second = await deliverOutboxMessage(await queuedRow());
    expect(first?.status).toBe("retrying");
    expect(second?.status).toBe("retrying");
    expect(captureException).toHaveBeenCalledTimes(1);
    const [err, ctx] = vi.mocked(captureException).mock.calls[0];
    expect(ctx).toEqual({ route: "email-outbox/smtp-auth", messageKind: "verification" });
    expect(JSON.stringify([(err as Error).message, ctx])).not.toMatch(/550|535|example\.test/);
  });
});
