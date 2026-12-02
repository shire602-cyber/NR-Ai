/**
 * T-232: a row going dead is reported once to captureException, tagged with the message kind and
 * never carrying the recipient address; the admin health counts read the real table.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

vi.mock("../../server/services/monitoring", async (orig) => ({
  ...(await orig<typeof import("../../server/services/monitoring")>()),
  captureException: vi.fn(),
}));
vi.mock("../../server/middleware/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/middleware/auth")>()),
  optionalAuthUser: vi.fn(async () => ({ isAdmin: true })),
}));

const h = useHarness();
const ADDRESS = "secret.recipient@example.test";

async function queuedRow(maxAttempts: number) {
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO email_outbox (to_address, subject, html, category, status, max_attempts,
                               next_attempt_at)
     VALUES ($1, 'T232', '<p>body</p>', 'invoice', 'queued', $2, now() AT TIME ZONE 'UTC')
     RETURNING id`,
    [ADDRESS, maxAttempts]
  );
  return row.id;
}

async function failingTransport(permanent: boolean) {
  const { EmailTransportError, setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride({
    name: "test",
    send: async () => {
      throw new EmailTransportError(`rejected ${ADDRESS}`, permanent);
    },
  } as any);
}

describe("T-232 dead email visibility", () => {
  beforeEach(async () => {
    const { captureException } = await import("../../server/services/monitoring");
    vi.mocked(captureException).mockClear();
  });

  it("captures once with the message kind and without the address when a row goes dead", async () => {
    const { deliverOutboxMessage } = await import("../../server/outbox");
    const { captureException } = await import("../../server/services/monitoring");
    await failingTransport(true);
    const result = await deliverOutboxMessage(await queuedRow(6));
    expect(result?.status).toBe("dead");
    expect(captureException).toHaveBeenCalledTimes(1);
    const [err, ctx] = vi.mocked(captureException).mock.calls[0];
    expect(ctx).toEqual({ messageKind: "invoice" });
    expect(JSON.stringify([String((err as Error).message), ctx])).not.toContain(ADDRESS);
  });

  it("does not capture a row that is only retrying, and health counts both", async () => {
    const { deliverOutboxMessage } = await import("../../server/outbox");
    const { captureException } = await import("../../server/services/monitoring");
    await failingTransport(false);
    const result = await deliverOutboxMessage(await queuedRow(6));
    expect(result?.status).toBe("retrying");
    expect(captureException).not.toHaveBeenCalled();

    const { createHealthHandler } = await import("../../server/routes/admin-health.routes");
    let body: any;
    const res: any = { status: () => res, json: (b: unknown) => (body = b) };
    await createHealthHandler("test")({} as any, res);
    expect(body.checks.emailDead).toBe(1);
    expect(body.checks.emailRetrying).toBe(1);
    expect(typeof body.checks.jobsFailed).toBe("number");
    expect(JSON.stringify(body)).not.toContain(ADDRESS);
  });
});
