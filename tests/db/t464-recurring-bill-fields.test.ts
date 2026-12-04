/**
 * T-464: every occurrence of a recurring bill works out its own due date (same offset from its
 * own bill date) and its own FX rate (the rate for the run date, never the one stored with the
 * template). A foreign occurrence with no rate fails instead of posting at a stale rate.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function usdRate(t: Tenant, rate: number, effectiveDate: string) {
  const res = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: "USD",
    toCurrency: "AED",
    rate,
    effectiveDate,
    confirmLargeMove: true,
  });
  expect(res.status, res.text).toBe(201);
}

function usdTemplate(extra: Record<string, unknown> = {}, nextRunOn = "2026-01-01") {
  return {
    name: "USD hosting",
    frequency: "monthly",
    next_run_on: nextRunOn,
    template: {
      vendor_name: "Cloud Vendor",
      currency: "USD",
      exchange_rate: "3.60",
      due_date: "2026-01-31",
      reverse_charge: true,
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 100, vat_rate: 5 }],
      ...extra,
    },
  };
}

const billsOf = (t: Tenant, recurringId: string) =>
  h.sql<{ bill_date: string; due_date: string; exchange_rate: string }>(
    `SELECT b.bill_date::date::text AS bill_date, b.due_date::date::text AS due_date,
            b.exchange_rate::text AS exchange_rate
       FROM vendor_bills b
      WHERE b.company_id = $1 AND b.origin_ref = $2 ORDER BY b.bill_date`,
    [t.company.id, recurringId]
  );

describe("T-464 recurring bill due date and FX rate per occurrence", () => {
  it("[T-464] March bill gets its own due date and the March rate", async () => {
    const t = await h.createTenant({ name: "T464Run" });
    await usdRate(t, 3.67, "2026-01-01");
    await usdRate(t, 3.7, "2026-03-01");
    const rec = await t.as.post(`${base(t)}/recurring-bills`, usdTemplate());
    expect(rec.status, rec.text).toBe(201);
    expect(rec.body.template.due_in_days).toBe(30);
    const run = () => t.as.post(`${base(t)}/recurring-bills/${rec.body.id}/run`, {});

    const jan = await run();
    expect(jan.status, jan.text).toBe(200);
    expect(jan.body.created).toBe(true);
    await h.sql(`UPDATE recurring_bills SET next_run_on = '2026-03-01' WHERE id = $1`, [
      rec.body.id,
    ]);
    const mar = await run();
    expect(mar.status, mar.text).toBe(200);
    expect(mar.body.created).toBe(true);

    const bills = await billsOf(t, rec.body.id);
    expect(bills.map((b) => b.bill_date)).toEqual(["2026-01-01", "2026-03-01"]);
    expect(bills[0].due_date).toBe("2026-01-31");
    expect(bills[1].due_date).toBe("2026-03-31");
    expect(Number(bills[0].exchange_rate)).toBe(3.67);
    expect(Number(bills[1].exchange_rate)).toBe(3.7);
  });

  it("[T-464] a template whose due date is before its first run is refused", async () => {
    const t = await h.createTenant({ name: "T464Neg" });
    const res = await t.as.post(
      `${base(t)}/recurring-bills`,
      usdTemplate({ due_date: "2025-12-15" })
    );
    expect(res.status, res.text).toBe(422);
    expect(res.body.code).toBe("RECURRING_BILL_DUE_BEFORE_START");
  });

  it("[T-464] a stored template with a stale due date falls back to vendor terms, then the run date", async () => {
    const t = await h.createTenant({ name: "T464Legacy" });
    await usdRate(t, 3.67, "2026-01-01");
    const vendor = await h.sql<{ id: string }>(
      `INSERT INTO vendors (company_id, name, payment_terms_days) VALUES ($1, 'Terms Vendor', 14) RETURNING id`,
      [t.company.id]
    );
    const make = async (extra: Record<string, unknown>) => {
      const rec = await t.as.post(
        `${base(t)}/recurring-bills`,
        usdTemplate({ due_date: undefined, ...extra }, "2026-03-01")
      );
      expect(rec.status, rec.text).toBe(201);
      // A row stored before T-464: a fixed due date earlier than the run date.
      await h.sql(
        `UPDATE recurring_bills SET template = template || '{"due_date":"2026-01-31"}'::jsonb WHERE id = $1`,
        [rec.body.id]
      );
      const run = await t.as.post(`${base(t)}/recurring-bills/${rec.body.id}/run`, {});
      expect(run.status, run.text).toBe(200);
      return (await billsOf(t, rec.body.id))[0];
    };
    expect((await make({ vendor_id: vendor[0].id, vendor_name: "Terms Vendor" })).due_date).toBe(
      "2026-03-15"
    );
    expect((await make({})).due_date).toBe("2026-03-01");
  });

  it("[T-477] a legacy row with only a vendor name takes that vendor's terms", async () => {
    const t = await h.createTenant({ name: "T477Name" });
    await usdRate(t, 3.67, "2026-01-01");
    await h.sql(
      `INSERT INTO vendors (company_id, name, payment_terms_days) VALUES ($1, 'Named Vendor', 30)`,
      [t.company.id]
    );
    const rec = await t.as.post(
      `${base(t)}/recurring-bills`,
      usdTemplate({ due_date: undefined, vendor_name: "Named Vendor" }, "2026-03-01")
    );
    expect(rec.status, rec.text).toBe(201);
    await h.sql(
      `UPDATE recurring_bills SET template = template || '{"due_date":"2026-01-31"}'::jsonb WHERE id = $1`,
      [rec.body.id]
    );
    const run = await t.as.post(`${base(t)}/recurring-bills/${rec.body.id}/run`, {});
    expect(run.status, run.text).toBe(200);
    expect((await billsOf(t, rec.body.id))[0].due_date).toBe("2026-03-31");
  });

  it("[T-477] a template exchange rate is not stored or returned", async () => {
    const t = await h.createTenant({ name: "T477Rate" });
    const rec = await t.as.post(`${base(t)}/recurring-bills`, usdTemplate());
    expect(rec.status, rec.text).toBe(201);
    expect(rec.body.template).not.toHaveProperty("exchange_rate");
    const row = await h.sql<{ has: boolean }>(
      `SELECT template ? 'exchange_rate' AS has FROM recurring_bills WHERE id = $1`,
      [rec.body.id]
    );
    expect(row[0].has).toBe(false);
  });

  // USD has the AED peg as a built-in rate, so a currency with no peg (EUR) proves the failure path.
  it("[T-464] a foreign occurrence with no rate does not post and stays due", async () => {
    const t = await h.createTenant({ name: "T464NoRate" });
    const rec = await t.as.post(
      `${base(t)}/recurring-bills`,
      usdTemplate({ currency: "EUR", exchange_rate: "4.00" })
    );
    expect(rec.status, rec.text).toBe(201);
    const run = await t.as.post(`${base(t)}/recurring-bills/${rec.body.id}/run`, {});
    expect(run.status, run.text).toBeGreaterThanOrEqual(400);
    expect(await billsOf(t, rec.body.id)).toEqual([]);
    const row = await h.sql<{ n: string; last: string | null }>(
      `SELECT next_run_on::date::text AS n, last_bill_id AS last FROM recurring_bills WHERE id = $1`,
      [rec.body.id]
    );
    expect(row[0]).toEqual({ n: "2026-01-01", last: null });
  });
});
