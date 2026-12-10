import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const SUB_OLD = "owner-weekly-executive-delivery";
const SUB_BUSY = "accountant-close-workpaper-delivery";

describe("SP-JOBS lighter report-delivery scan query", () => {
  it("keeps the 200-run window without snapshot columns", async () => {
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
    expect(recent200).toHaveLength(200);
    expect(recent200.some((row) => row.subscriptionId === SUB_OLD)).toBe(false);

    const summaries = await storage.getRecentReportDeliveryRunSummaries(t.company.id, {
      limit: 200,
    });
    expect(summaries).toHaveLength(200);
    expect(new Set(summaries.map((row) => row.id))).toEqual(
      new Set(recent200.map((row) => row.id))
    );
    expect(summaries.some((row) => row.subscriptionId === SUB_OLD)).toBe(false);
    expect(summaries.some((row) => row.id === oldRun.id)).toBe(false);
    expect(summaries.find((row) => row.id === newestBusyRun.id)).toMatchObject({
      id: newestBusyRun.id,
      subscriptionId: SUB_BUSY,
      status: "sent",
      readinessStatus: "ready",
      reportCount: 4,
      readyReportCount: 4,
      blockedReason: null,
      errorMessage: null,
    });

    for (const row of summaries) {
      expect("snapshot" in row).toBe(false);
    }
  });
});
