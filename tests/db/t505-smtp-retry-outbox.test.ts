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

async function queuedRow(
  opts: {
    attempts?: number;
    ageHours?: number;
    category?: string;
    sensitive?: boolean;
    dueSecondsAgo?: number;
  } = {}
) {
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO email_outbox (to_address, subject, html, category, sensitive, status, max_attempts,
                               attempts, next_attempt_at, created_at)
     VALUES ($1, 'T505', '<p>body</p>', $4, $5, 'queued', 6, $2,
             (now() AT TIME ZONE 'UTC') - make_interval(secs => $6::int),
             (now() AT TIME ZONE 'UTC') - make_interval(hours => $3::int))
     RETURNING id`,
    [
      ADDRESS,
      opts.attempts ?? 0,
      opts.ageHours ?? 0,
      opts.category ?? "verification",
      opts.sensitive ?? false,
      opts.dueSecondsAgo ?? 0,
    ]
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

  it("a password-reset (auth, sensitive) row goes dead at once on quota instead of waiting 1h", async () => {
    const { deliverOutboxMessage } = await import("../../server/outbox");
    await failWith("quota");
    const result = await deliverOutboxMessage(
      await queuedRow({ category: "auth", sensitive: true })
    );
    expect(result?.status).toBe("dead");
  });

  it("a portal_login row goes dead at once on an auth failure; verification mail retries", async () => {
    const { deliverOutboxMessage } = await import("../../server/outbox");
    await failWith("auth");
    expect(
      (await deliverOutboxMessage(await queuedRow({ category: "portal_login", sensitive: true })))
        ?.status
    ).toBe("dead");
    expect(
      (await deliverOutboxMessage(await queuedRow({ category: "security", sensitive: true })))
        ?.status
    ).toBe("retrying");
  });

  it("a repeated deliver on a retrying row that is not yet due does not send", async () => {
    const { deliverOutboxMessage } = await import("../../server/outbox");
    const { EmailTransportError, setEmailTransportOverride, SMTP_QUOTA_RETRY_MS } =
      await import("../../server/outbox/providers");
    const send = vi.fn(async () => {
      throw new EmailTransportError("quota", false, SMTP_QUOTA_RETRY_MS, "quota");
    });
    setEmailTransportOverride({ name: "test", send } as any);
    const id = await queuedRow();
    await deliverOutboxMessage(id);
    const [before] = await h.sql<any>(`SELECT * FROM email_outbox WHERE id = $1`, [id]);
    expect(send).toHaveBeenCalledTimes(1);
    const again = await deliverOutboxMessage(id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(again?.status).toBe("retrying");
    const [after] = await h.sql<any>(`SELECT * FROM email_outbox WHERE id = $1`, [id]);
    expect(after.next_attempt_at).toEqual(before.next_attempt_at);
    expect(after.attempts).toBe(before.attempts);
  });

  it("a message-level 452 does not stop the tick: the healthy row after it is sent", async () => {
    const { processOutbox } = await import("../../server/outbox");
    const {
      EmailTransportError,
      setEmailTransportOverride,
      SMTP_QUOTA_RETRY_MS,
      classifySmtpError,
    } = await import("../../server/outbox/providers");
    const c = classifySmtpError({ responseCode: 452, response: "452 4.2.2 recipient over quota" });
    const poison = await queuedRow({ dueSecondsAgo: 8003 });
    const healthy = await queuedRow({ dueSecondsAgo: 8002 });
    const send = vi.fn(async (m: { outboxId: string }) => {
      if (m.outboxId === poison) {
        throw new EmailTransportError("452", false, SMTP_QUOTA_RETRY_MS, c.kind, c.mailboxWide);
      }
      return { providerMessageId: "<ok>" };
    });
    setEmailTransportOverride({ name: "test", send } as any);
    await processOutbox(50);
    expect(send).toHaveBeenCalledTimes(2);
    const rows = await h.sql<any>(
      `SELECT id, status FROM email_outbox WHERE id = ANY($1::uuid[])`,
      [[poison, healthy]]
    );
    const byId = Object.fromEntries(rows.map((r: any) => [r.id, r.status]));
    expect(byId[poison]).toBe("retrying");
    expect(byId[healthy]).toBe("sent");
  });

  it("a row deferred straight to dead records the reason, provider and one capture", async () => {
    const { processOutbox } = await import("../../server/outbox");
    const { captureException } = await import("../../server/services/monitoring");
    const { EmailTransportError, setEmailTransportOverride, SMTP_AUTH_RETRY_MS } =
      await import("../../server/outbox/providers");
    setEmailTransportOverride({
      name: "test",
      send: async () => {
        throw new EmailTransportError("535", false, SMTP_AUTH_RETRY_MS, "auth");
      },
    } as any);
    await queuedRow({ attempts: 0, dueSecondsAgo: 7003 });
    const doomed = await queuedRow({
      category: "portal_login",
      sensitive: true,
      dueSecondsAgo: 7002,
    });
    vi.mocked(captureException).mockClear();
    await processOutbox(50);
    const [row] = await h.sql<any>(
      `SELECT status, last_error, provider FROM email_outbox WHERE id = $1`,
      [doomed]
    );
    expect(row.status).toBe("dead");
    expect(row.last_error).toBeTruthy();
    expect(row.provider).toBe("test");
    const deadCalls = vi
      .mocked(captureException)
      .mock.calls.filter(([, ctx]) => (ctx as any)?.messageKind === "portal_login");
    expect(deadCalls).toHaveLength(1);
    expect(deadCalls[0][1]).toEqual({ messageKind: "portal_login" });
  });

  it("the first auth failure of a tick stops further logins: the rest are deferred unsent", async () => {
    const { processOutbox } = await import("../../server/outbox");
    const { EmailTransportError, setEmailTransportOverride, SMTP_AUTH_RETRY_MS } =
      await import("../../server/outbox/providers");
    const send = vi.fn(async () => {
      throw new EmailTransportError("535", false, SMTP_AUTH_RETRY_MS, "auth");
    });
    setEmailTransportOverride({ name: "test", send } as any);
    // Older due time claims first; far enough in the past to sort ahead of other rows.
    const ids = [
      await queuedRow({ attempts: 2, dueSecondsAgo: 9003 }),
      await queuedRow({ attempts: 2, dueSecondsAgo: 9002 }),
      await queuedRow({ attempts: 2, dueSecondsAgo: 9001 }),
    ];
    await processOutbox(50);
    expect(send).toHaveBeenCalledTimes(1);
    const rows = await h.sql<any>(
      `SELECT status, attempts, next_attempt_at FROM email_outbox WHERE id = ANY($1::uuid[])`,
      [ids]
    );
    expect(rows.map((r: any) => r.status)).toEqual(["retrying", "retrying", "retrying"]);
    expect(rows.map((r: any) => r.attempts)).toEqual([2, 2, 2]);
    const times = new Set(rows.map((r: any) => new Date(r.next_attempt_at).getTime()));
    expect(times.size).toBe(1);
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
