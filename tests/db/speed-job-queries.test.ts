import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const SUB_OLD = "owner-weekly-executive-delivery";
const SUB_BUSY = "accountant-close-workpaper-delivery";

describe("SP-JOBS lighter report-delivery scan query", () => {
  it("returns one newest row per subscription without snapshot even beyond 200 runs", async () => {
    const t = await h.createTenant();

    const [oldRun] = await h.sql<{ id: string }>(
      `INSERT INTO company_report_delivery_runs (
         company_id, subscription_id, status, readiness_status, scheduled_for,
         channel, format, recipients, delivery_guardrail, report_count, ready_report_count,
         snapshot, created_at, updated_at
       )
       VALUES (
         $1, $2, 'sent', 'ready', timestamp '2026-01-01 08:00:00',
         'Email with PDF and Excel attachments', 'Management pack workbook',
         'Owner', 'Review guardrail', 6, 6,
         '{"heavy":"payload"}'::jsonb,
         timestamp '2026-01-01 00:00:00', timestamp '2026-01-01 00:00:00'
       )
       RETURNING id`,
      [t.company.id, SUB_OLD]
    );

    await h.sql(
      `INSERT INTO company_report_delivery_runs (
         company_id, subscription_id, status, readiness_status, scheduled_for,
         channel, format, recipients, delivery_guardrail, report_count, ready_report_count,
         snapshot, created_at, updated_at
       )
       SELECT
         $1,
         $2,
         'sent',
         'ready',
         timestamp '2026-01-02 00:00:00' + (g * interval '1 minute'),
         'Email with PDF and Excel attachments',
         'Close review workbook',
         'Accountant',
         'Review guardrail',
         4,
         4,
         jsonb_build_object('seq', g),
         timestamp '2026-01-02 00:00:00' + (g * interval '1 minute'),
         timestamp '2026-01-02 00:00:00' + (g * interval '1 minute')
       FROM generate_series(1, 205) AS g`,
      [t.company.id, SUB_BUSY]
    );

    const [newestBusyRun] = await h.sql<{ id: string }>(
      `SELECT id FROM company_report_delivery_runs
        WHERE company_id = $1 AND subscription_id = $2
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [t.company.id, SUB_BUSY]
    );

    const { storage } = await import("../../server/storage");

    const recent200 = await storage.getReportDeliveryRuns(t.company.id, { limit: 200 });
    expect(recent200.some((row) => row.subscriptionId === SUB_OLD)).toBe(false);

    const latest = await storage.getLatestReportDeliveryRunsBySubscription(t.company.id);
    expect(latest).toHaveLength(2);

    const bySubscription = new Map(latest.map((row) => [row.subscriptionId, row]));
    expect(bySubscription.get(SUB_OLD)).toMatchObject({
      id: oldRun.id,
      subscriptionId: SUB_OLD,
      status: "sent",
      readinessStatus: "ready",
      reportCount: 6,
      readyReportCount: 6,
      blockedReason: null,
      errorMessage: null,
    });
    expect(bySubscription.get(SUB_BUSY)?.id).toBe(newestBusyRun.id);

    for (const row of latest) {
      expect("snapshot" in row).toBe(false);
    }
  });
});
