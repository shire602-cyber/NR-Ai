/**
 * T-401: anomaly rules compare base-currency amounts. A foreign receipt is judged and shown at its
 * base_currency_amount; a foreign row with base 0 or no exchange_rate_source is excluded.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function receipt(
  t: Tenant,
  merchant: string,
  amount: number,
  cur: string,
  base: number,
  src: string | null,
  dayOffset = 0
) {
  const [r] = await h.sql<{ id: string }>(
    `INSERT INTO receipts (company_id, merchant, date, amount, currency, exchange_rate, exchange_rate_source, base_currency_amount, uploaded_by)
     VALUES ($1, $2, CURRENT_DATE - $3::int, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [t.company.id, merchant, dayOffset, amount, cur, src ? 0.025 : 1, src, base, t.user.id]
  );
  return r.id;
}

async function alerts(t: Tenant) {
  const res = await t.as.post(`/api/companies/${t.company.id}/anomalies/scan`, {});
  expect(res.status).toBe(200);
  return res.body.anomalies as any[];
}

async function sixAed(t: Tenant) {
  for (let i = 0; i < 6; i++) await receipt(t, `Shop ${i}`, 100 + i, "AED", 100 + i, null, i + 1);
}

describe("T-401 anomaly rules use base currency", () => {
  it("(a) a JPY 20,000 receipt worth AED 500 is not a critical unusual amount", async () => {
    const t = await h.createTenant();
    await sixAed(t);
    const id = await receipt(t, "Tokyo Store", 20000, "JPY", 500, "manual", 8);
    const list = await alerts(t);
    expect(list.filter((a) => a.relatedId === id && a.rule === "unusual_amount")).toEqual([]);
    expect(list.filter((a) => a.severity === "critical")).toEqual([]);
  });

  it("(a2) a genuinely large foreign receipt is shown at its base amount", async () => {
    const t = await h.createTenant();
    await sixAed(t);
    const id = await receipt(t, "Big Tokyo", 2000000, "JPY", 50000, "manual", 8);
    const hit = (await alerts(t)).find((a) => a.relatedId === id && a.rule === "unusual_amount");
    expect(hit?.amount).toBe(50000);
  });

  it("(b) unresolved foreign receipts raise no alert and do not move the average", async () => {
    const t = await h.createTenant();
    await sixAed(t);
    const noSource = await receipt(t, "No Source", 90000, "JPY", 3000, null, 8);
    const zeroBase = await receipt(t, "Zero Base", 90000, "JPY", 0, "manual", 9);
    const probe = await receipt(t, "Probe", 3000, "AED", 3000, null, 10);
    const list = await alerts(t);
    expect(list.filter((a) => a.relatedId === noSource || a.relatedId === zeroBase)).toEqual([]);
    // average of the 6 AED rows + probe stays small, so AED 3,000 is flagged as unusual
    expect(list.some((a) => a.relatedId === probe && a.rule === "unusual_amount")).toBe(true);
  });

  it("(c) an AED-only fixture keeps its alerts", async () => {
    const t = await h.createTenant();
    await sixAed(t);
    const big = await receipt(t, "Big AED", 6000, "AED", 6000, null, 8);
    const list = await alerts(t);
    expect(
      list.some((a) => a.relatedId === big && a.rule === "unusual_amount" && a.amount === 6000)
    ).toBe(true);
    expect(list.some((a) => a.relatedId === big && a.rule === "round_number")).toBe(true);
  });

  it("groups duplicate receipts by currency", async () => {
    const t = await h.createTenant();
    await receipt(t, "A", 500, "AED", 500, null, 1);
    await receipt(t, "B", 500, "USD", 1835, "manual", 1);
    expect((await alerts(t)).filter((a) => a.rule === "duplicate_amount")).toEqual([]);
  });
});
