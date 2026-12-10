/**
 * T-1055: a report pack must never be emailed twice for the same window or the same retry.
 *
 * Needs real Postgres: the cases fire several scans and retries at once, each on its own
 * connection (PGlite has one connection, so the interleavings below cannot happen there and
 * the whole file is skipped). Everything is counted at the email: transport sends and
 * `email_outbox` rows, not just run rows.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const SUB = "owner-weekly-executive-delivery";
/** A Monday, 10:00 UTC: the weekly Monday window (08:00) is open and nothing has run yet. */
const MON_1 = new Date("2026-12-07T10:00:00Z");
/** The next window, one week later. */
const MON_2 = new Date("2026-12-14T10:00:00Z");

let t: Tenant;
let sends: ReturnType<typeof vi.fn>;
let release: (() => void) | null = null;

async function scanner() {
  const mod = await import("../../server/services/report-delivery-scheduler.service");
  return mod.scanDueReportDeliveries;
}

async function useTransport(gate?: Promise<void>) {
  const { setEmailTransportOverride } = await import("../../server/outbox");
  sends = vi.fn(async () => {
    if (gate) await gate;
    return { providerMessageId: "m" };
  });
  setEmailTransportOverride({ name: "test", send: sends as never });
}

/** Every other catalog subscription is paused so only SUB is scanned. */
async function onlySubscription(companyId: string) {
  const { storage } = await import("../../server/storage");
  const { getReportDeliveryPlans } = await import("../../server/services/report-delivery.service");
  for (const plan of getReportDeliveryPlans({ now: MON_1, settings: [] })) {
    if (plan.id === SUB) continue;
    await storage.upsertReportDeliverySubscriptionSetting({
      companyId,
      subscriptionId: plan.id,
      enabled: false,
    });
  }
}

const runs = () =>
  h.sql<{
    id: string;
    status: string;
    scheduled_for: Date;
    retried_from_run_id: string | null;
    created_at: Date;
  }>(
    `SELECT id, status, scheduled_for, retried_from_run_id, created_at
       FROM company_report_delivery_runs
      WHERE company_id = $1 AND subscription_id = $2 ORDER BY created_at, id`,
    [t.company.id, SUB]
  );

const outboxRows = () =>
  h.sql<{ id: string; related_entity_id: string; status: string }>(
    `SELECT id, related_entity_id, status FROM email_outbox
      WHERE company_id = $1 AND category = 'report_delivery'`,
    [t.company.id]
  );

async function insertRun(
  status: string,
  scheduledFor: string,
  createdAt: string,
  extra: { retriedFrom?: string; updatedAt?: string } = {}
): Promise<string> {
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO company_report_delivery_runs (
       company_id, subscription_id, status, readiness_status, scheduled_for, channel, format,
       recipients, delivery_guardrail, report_count, ready_report_count, retried_from_run_id,
       error_message, created_at, updated_at)
     VALUES ($1, $2, $3, 'ready', $4, 'Email with PDF and Excel attachments', 'Management pack workbook',
       'Owner', 'Review guardrail', 4, 4, $5, $6, $7, $8) RETURNING id`,
    [
      t.company.id,
      SUB,
      status,
      scheduledFor,
      extra.retriedFrom ?? null,
      status === "failed" ? "provider down" : null,
      createdAt,
      extra.updatedAt ?? createdAt,
    ]
  );
  return row.id;
}

const retryUrl = (runId: string) =>
  `/api/companies/${t.company.id}/report-delivery/runs/${runId}/retry`;

beforeAll(async () => {
  // One tenant for the file; each case starts by clearing runs, outbox and the clock state.
  t = await h.createTenant({ emailVerified: true });
  await onlySubscription(t.company.id);
});

afterEach(async () => {
  release?.();
  release = null;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
  await h.sql(`DELETE FROM email_outbox WHERE company_id = $1`, [t.company.id]);
  await h.sql(`DELETE FROM company_report_delivery_artifacts WHERE company_id = $1`, [
    t.company.id,
  ]);
  await h.sql(`DELETE FROM company_report_delivery_runs WHERE company_id = $1`, [t.company.id]);
});

const parallel = <T>(n: number, fn: (i: number) => Promise<T>) =>
  Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

describe("T-1055 report packs are never sent twice (real Postgres)", () => {
  it("two scans at once send one pack for the window", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport();
    const scan = await scanner();
    await parallel(4, () => scan(MON_1));
    const all = await runs();
    expect(all.filter((r) => r.status !== "failed")).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(1);
    expect(sends).toHaveBeenCalledTimes(1);
  });

  it("a scan while the first send is still running does not send again", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const scan = await scanner();
    const first = scan(MON_1);
    // Wait until the first scan's run exists and is mid-send.
    for (let i = 0; i < 100 && (await runs()).length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await scan(new Date(MON_1.getTime() + 60_000));
    release?.();
    await first;
    expect(await outboxRows()).toHaveLength(1);
    expect(sends).toHaveBeenCalledTimes(1);
  });

  it("two retries of the same failed run at once send one pack", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport();
    const failed = await insertRun("failed", "2026-12-07T08:00:00Z", "2026-12-07 08:30:00");
    const [a, b, c] = await Promise.all([
      t.as.post(retryUrl(failed), {}),
      t.as.post(retryUrl(failed), {}),
      t.as.post(retryUrl(failed), {}),
    ]);
    const created = [a, b, c].filter((r) => r.status === 201);
    expect(created).toHaveLength(1);
    for (const r of [a, b, c]) expect([201, 409]).toContain(r.status);
    expect(await outboxRows()).toHaveLength(1);
    expect(sends).toHaveBeenCalledTimes(1);
  });

  it("a later retry after the first retry failed again still sends", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    const { EmailTransportError } = await import("../../server/outbox");
    const { setEmailTransportOverride } = await import("../../server/outbox");
    const failing = vi.fn(async () => {
      throw new EmailTransportError("provider down", false);
    });
    setEmailTransportOverride({ name: "test", send: failing as never });
    const failed = await insertRun("failed", "2026-12-07T08:00:00Z", "2026-12-07 08:30:00");
    const r1 = await t.as.post(retryUrl(failed), {});
    expect(r1.status, r1.text).toBe(201);
    expect(r1.body.run.status).toBe("failed");
    await useTransport();
    // Retrying the retry (the run the user now sees as failed) must work.
    const r2 = await t.as.post(retryUrl(r1.body.run.id), {});
    expect(r2.status, r2.text).toBe(201);
    expect(r2.body.run.status).toBe("sent");
    expect(sends).toHaveBeenCalledTimes(1);
    // The family has been sent now: retrying the original again would send a second copy.
    const r3 = await t.as.post(retryUrl(failed), {});
    expect(r3.status, r3.text).toBe(409);
    expect(sends).toHaveBeenCalledTimes(1);
  });

  it("a scan racing a retry neither resends nor skips a window", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport();
    const scan = await scanner();
    // Window 1 went out; an older run (previous week) failed and is retried while window 2 is scanned.
    const older = await insertRun("failed", "2026-11-30T08:00:00Z", "2026-11-30 08:30:00");
    await insertRun("sent", "2026-12-07T08:00:00Z", "2026-12-07 08:30:00");
    await Promise.all([scan(MON_2), t.as.post(retryUrl(older), {})]);
    await scan(MON_2);
    await scan(new Date(MON_2.getTime() + 3_600_000));
    const all = await runs();
    // Exactly one scan run for window 2 and one retry run (which keeps the newest run's place).
    expect(
      all.filter(
        (r) =>
          !r.retried_from_run_id && r.scheduled_for.toISOString() === "2026-12-14T08:00:00.000Z"
      )
    ).toHaveLength(1);
    expect(all.filter((r) => r.retried_from_run_id === older)).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(2);
    // The next scan one week on finds window 3, not window 2 again.
    const latestScheduled = await h.sql<{ scheduled_for: Date }>(
      `SELECT scheduled_for FROM company_report_delivery_runs
        WHERE company_id = $1 AND subscription_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [t.company.id, SUB]
    );
    expect(latestScheduled[0].scheduled_for.toISOString()).toBe("2026-12-14T08:00:00.000Z");
  });

  it("window 2 is not sent again when a retry row already sits after it (state left by the old race)", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport();
    const scan = await scanner();
    const older = await insertRun("failed", "2026-11-30T08:00:00Z", "2026-11-30 08:30:00");
    await insertRun("sent", "2026-12-07T08:00:00Z", "2026-12-07 08:30:00");
    await insertRun("sent", "2026-12-14T08:00:00Z", "2026-12-14 08:30:00");
    // The retry read the latest run before window 2 existed, so it stored window 1's date.
    await insertRun("sent", "2026-12-07T08:00:00Z", "2026-12-14 08:31:00", { retriedFrom: older });
    await scan(new Date("2026-12-14T11:00:00Z"));
    expect(sends).not.toHaveBeenCalled();
    expect(await runs()).toHaveLength(4);
  });

  it("a double click on send-now sends one pack", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport();
    const url = `/api/companies/${t.company.id}/report-delivery/subscriptions/${SUB}/queue`;
    const rs = await Promise.all([t.as.post(url, {}), t.as.post(url, {})]);
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(1);
  });

  it("a run left queued by a crash is marked failed, holds the schedule and can be retried", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport();
    const scan = await scanner();
    // Claimed at the Monday window, then the process died: nothing rendered, nothing queued.
    const stuck = await insertRun("rendering", "2026-12-07T08:00:00Z", "2026-12-07 08:30:00", {
      updatedAt: "2026-12-07 08:30:00",
    });
    await scan(MON_2);
    const [afterScan] = await h.sql<{ status: string; error_message: string | null }>(
      `SELECT status, error_message FROM company_report_delivery_runs WHERE id = $1`,
      [stuck]
    );
    expect(afterScan.status).toBe("failed");
    expect(afterScan.error_message).toBeTruthy();
    // It holds the schedule (handoff rule of #1359): no new pack goes out until it is retried.
    expect(sends).not.toHaveBeenCalled();
    expect(await runs()).toHaveLength(1);
    const retry = await t.as.post(retryUrl(stuck), {});
    expect(retry.status, retry.text).toBe(201);
    expect(retry.body.run.status).toBe("sent");
    expect(sends).toHaveBeenCalledTimes(1);
  });

  it("a run that is only a few minutes old is left alone (its send may still be running)", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport();
    const scan = await scanner();
    const fresh = new Date(MON_2.getTime() - 5 * 60_000).toISOString();
    const live = await insertRun("rendering", "2026-12-14T08:00:00Z", fresh, { updatedAt: fresh });
    await scan(MON_2);
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM company_report_delivery_runs WHERE id = $1`,
      [live]
    );
    expect(row.status).toBe("rendering");
    expect(sends).not.toHaveBeenCalled();
  });
  // Last in the file: resetModules gives the second "instance" its own pool and module state, and
  // later imports would then see that second graph instead of the one the harness app uses.
  it("two app instances (separate pools and module graphs) scanning at once send one pack", async (ctx) => {
    if (!h.concurrencySupported) return ctx.skip();
    await useTransport();
    const scanA = await scanner();
    vi.resetModules();
    const outboxB = await import("../../server/outbox");
    outboxB.setEmailTransportOverride({ name: "test", send: sends as never });
    const modB = await import("../../server/services/report-delivery-scheduler.service");
    await Promise.all([scanA(MON_1), modB.scanDueReportDeliveries(MON_1)]);
    expect((await runs()).filter((r) => r.status !== "failed")).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(1);
    expect(sends).toHaveBeenCalledTimes(1);
  });
});

describe("T-1055 migration 0184 (claim key)", () => {
  it("is idempotent, and rows written without the key (the old app version) stay NULL and may repeat", async () => {
    const fs = await import("node:fs");
    const sqlText = fs.readFileSync("migrations/0184_report_delivery_run_claim_key.sql", "utf8");
    for (const statement of sqlText.split("--> statement-breakpoint")) {
      // A second run of every statement is a no-op (SET LOCAL is harmless outside a transaction).
      await h.sql(statement.replace("SET LOCAL", "SET"));
    }
    const a = await insertRun("sent", "2026-12-07T08:00:00Z", "2026-12-07 08:30:00");
    const b = await insertRun("sent", "2026-12-07T08:00:00Z", "2026-12-07 08:31:00");
    const rows = await h.sql<{ id: string; claim_key: string | null }>(
      `SELECT id, claim_key FROM company_report_delivery_runs WHERE id IN ($1, $2)`,
      [a, b]
    );
    expect(rows.map((r) => r.claim_key)).toEqual([null, null]);
    await h.sql(`DELETE FROM company_report_delivery_runs WHERE id IN ($1, $2)`, [a, b]);
    // A key is unique per company.
    const key = "scheduled:x:2026-12-07T08:00:00.000Z";
    const ins = () =>
      h.sql(
        `INSERT INTO company_report_delivery_runs (company_id, subscription_id, status, readiness_status,
           scheduled_for, claim_key, channel, format, recipients, delivery_guardrail)
         VALUES ($1, 'x', 'queued', 'ready', now(), $2, 'c', 'f', 'r', 'g')`,
        [t.company.id, key]
      );
    await ins();
    await expect(ins()).rejects.toThrow(/uq_company_report_delivery_runs_claim_key/);
    await h.sql(`DELETE FROM company_report_delivery_runs WHERE company_id = $1`, [t.company.id]);
  });
});

describe("T-1055 getLatestReportDeliveryRunScheduledFor", () => {
  it("returns the scheduledFor of the newest-created run of that company and subscription only", async () => {
    const { storage } = await import("../../server/storage");
    const other = await h.createTenant();
    expect(await storage.getLatestReportDeliveryRunScheduledFor(t.company.id, SUB)).toBeNull();
    // Newest created has the OLDER scheduledFor: ordering is by creation, not by max.
    await insertRun("sent", "2026-12-14T08:00:00Z", "2026-12-14 08:30:00");
    await insertRun("sent", "2026-12-07T08:00:00Z", "2026-12-15 09:00:00");
    // A different subscription of the same company and the same subscription of another
    // company, both newer, must not be seen.
    await h.sql(
      `INSERT INTO company_report_delivery_runs (company_id, subscription_id, status, readiness_status,
         scheduled_for, channel, format, recipients, delivery_guardrail, created_at, updated_at)
       VALUES ($1, 'accountant-close-workpaper-delivery', 'sent', 'ready', '2027-01-01', 'c', 'f', 'r', 'g',
         '2026-12-20', '2026-12-20'),
              ($2, $3, 'sent', 'ready', '2027-02-01', 'c', 'f', 'r', 'g', '2026-12-21', '2026-12-21')`,
      [t.company.id, other.company.id, SUB]
    );
    const got = await storage.getLatestReportDeliveryRunScheduledFor(t.company.id, SUB);
    expect(got?.toISOString()).toBe("2026-12-07T08:00:00.000Z");
    expect(await storage.getLatestReportDeliveryRunScheduledFor(other.company.id, SUB)).toEqual(
      new Date("2027-02-01T00:00:00Z")
    );
    expect(
      await storage.getLatestReportDeliveryRunScheduledFor(other.company.id, "no-such")
    ).toBeNull();
  });
});
