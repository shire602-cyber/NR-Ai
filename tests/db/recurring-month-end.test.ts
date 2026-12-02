/**
 * T-269: a recurring invoice or bill that runs on a month end must not skip a month (31 Jan used
 * to advance to 3 Mar via setUTCMonth overflow). Month steps clamp to the month end instead.
 */
import { describe, expect, it } from "vitest";
import { freezeTime, useHarness } from "./harness";

const h = useHarness();

async function tickAt(iso: string) {
  const thaw = freezeTime(iso);
  try {
    const { generateDueRecurringInvoices } =
      await import("../../server/services/scheduler.service");
    return await generateDueRecurringInvoices();
  } finally {
    thaw();
  }
}

describe("T-269 recurring runs near a month end", () => {
  it("recurring invoice started on 2031-01-31 runs again on 2031-02-28", async () => {
    const t = await h.createTenant();
    const created = await t.as.post(`/api/companies/${t.company.id}/recurring-invoices`, {
      customerName: "Month End LLC",
      frequency: "monthly",
      startDate: "2031-01-31",
      lines: [{ description: "Retainer", quantity: 1, unitPrice: 100, vatRate: 0.05 }],
    });
    expect(created.status, created.text).toBe(200);
    const id = created.body.id as string;
    await h.sql(`UPDATE recurring_invoices SET next_run_date = '2031-01-31' WHERE id = $1`, [id]);
    const next = async () =>
      (
        await h.sql<{ next: string }>(
          `SELECT to_char(next_run_date, 'YYYY-MM-DD') AS next FROM recurring_invoices WHERE id = $1`,
          [id]
        )
      )[0].next;
    const count = async () =>
      Number(
        (
          await h.sql<{ n: string }>(`SELECT count(*) AS n FROM invoices WHERE company_id = $1`, [
            t.company.id,
          ])
        )[0].n
      );

    await tickAt("2031-01-31T06:00:00Z");
    expect(await count()).toBe(1);
    expect(await next()).toBe("2031-02-28");

    await tickAt("2031-02-28T06:00:00Z");
    expect(await count()).toBe(2);
    expect(await next()).toBe("2031-03-28");
  });

  it("recurring bill starting 2031-01-31 schedules its February run on 2031-02-28", async () => {
    const t = await h.createTenant();
    const base = `/api/companies/${t.company.id}`;
    const rec = await t.as.post(`${base}/recurring-bills`, {
      name: "Rent",
      frequency: "monthly",
      next_run_on: "2031-01-31",
      template: {
        vendor_name: "Landlord",
        line_items: [{ description: "Rent", quantity: 1, unit_price: 100, vat_rate: 5 }],
      },
    });
    expect(rec.status, rec.text).toBe(201);
    const nextRun = async () =>
      (
        await h.sql<{ day: string }>(
          `SELECT next_run_on::text AS day FROM recurring_bills WHERE id = $1`,
          [rec.body.id]
        )
      )[0].day;

    const run = await t.as.post(`${base}/recurring-bills/${rec.body.id}/run`, {});
    expect(run.status, run.text).toBe(200);
    expect(run.body.created).toBe(true);
    expect(await nextRun()).toBe("2031-02-28");

    const second = await t.as.post(`${base}/recurring-bills/${rec.body.id}/run`, {});
    expect(second.status, second.text).toBe(200);
    expect(second.body.bill.bill_date.slice(0, 10)).toBe("2031-02-28");
    expect(await nextRun()).toBe("2031-03-28");
  });
});
