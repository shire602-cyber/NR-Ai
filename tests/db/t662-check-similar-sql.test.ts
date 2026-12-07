// T-662: POST /api/companies/:id/invoices/check-similar applies its "any two of customer name,
// total within 10%, date within 7 days" rule in SQL (no load of every invoice), keeps the old
// rule, is scoped to the company and returns at most five rows.
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

interface Fixture {
  number: string;
  customer: string;
  total: number;
  date: string; // UTC wall time, no zone
}

interface Query {
  customerName?: string;
  total?: number;
  date?: string;
}

// The previous Node implementation, kept here as the oracle for parity.
function oracleMatches(fx: Fixture, q: Query): boolean {
  const name = (q.customerName ?? "").toLowerCase();
  const other = fx.customer.toLowerCase();
  const customerMatch = !!name && !!other && (other.includes(name) || name.includes(other));
  const amountMatch = !!q.total && !!fx.total && Math.abs(fx.total - q.total) / q.total < 0.1;
  let dateMatch = false;
  if (q.date && fx.date) {
    const diff = Math.abs(new Date(q.date).getTime() - new Date(`${fx.date}Z`).getTime());
    dateMatch = diff / 86_400_000 <= 7;
  }
  return [customerMatch, amountMatch, dateMatch].filter(Boolean).length >= 2;
}

const BASE: Query = { customerName: "Acme Trading", total: 1000, date: "2026-03-10" };

const FIXTURES: Fixture[] = [
  // matches
  { number: "M-ALL", customer: "Acme Trading LLC", total: 1050, date: "2026-03-12T00:00:00" },
  { number: "M-CUST-AMT", customer: "ACME TRADING", total: 950, date: "2026-09-01T00:00:00" },
  { number: "M-CUST-DATE", customer: "Acme", total: 5000, date: "2026-03-15T00:00:00" },
  { number: "M-AMT-DATE", customer: "Other Co", total: 1099.99, date: "2026-03-03T00:00:00" },
  // each condition broken once
  { number: "N-CUST-ONLY", customer: "Acme Trading", total: 5000, date: "2026-09-01T00:00:00" },
  { number: "N-AMT-ONLY", customer: "Other Co", total: 1000, date: "2026-09-01T00:00:00" },
  { number: "N-DATE-ONLY", customer: "Other Co", total: 5000, date: "2026-03-10T00:00:00" },
  // exactly 10% away is not "within" (strict <), customer is the only other match
  { number: "N-AMT-10PCT", customer: "Acme Trading", total: 1100, date: "2026-09-01T00:00:00" },
  // one second past seven days
  { number: "N-DATE-7D1S", customer: "Acme Trading", total: 5000, date: "2026-03-17T00:00:01" },
  // exactly seven days is inside
  { number: "M-DATE-7D", customer: "Acme Trading", total: 5000, date: "2026-03-17T00:00:00" },
  { number: "N-ZERO-TOTAL", customer: "Acme Trading", total: 0, date: "2026-09-01T00:00:00" },
  { number: "N-NOTHING", customer: "Zed", total: 1, date: "2020-01-01T00:00:00" },
  { number: "N-WILDCARD", customer: "100% off_deal", total: 5000, date: "2026-09-01T00:00:00" },
];

const QUERIES: Query[] = [
  BASE,
  { customerName: "", total: 1000, date: "2026-03-10" },
  { customerName: "acme trading llc", total: 1000, date: "2026-03-10" },
  { customerName: "Acme Trading", total: 1000 },
  { customerName: "Acme Trading", date: "2026-03-10" },
  { total: 1000, date: "2026-03-10" },
  { customerName: "Acme Trading" },
  { customerName: "100%", total: 5000 },
  { customerName: "_", total: 5000 },
  { customerName: "Acme", total: -100 },
  { customerName: "Acme", total: 0, date: "2026-03-10" },
  { customerName: "Acme", total: 1000, date: "not a date" },
];

async function seed(companyId: string, fixtures: Fixture[]) {
  for (const fx of fixtures) {
    await h.sql(
      `INSERT INTO invoices (company_id, number, customer_name, date, total)
       VALUES ($1, $2, $3, $4::timestamp, $5)`,
      [companyId, fx.number, fx.customer, fx.date, fx.total]
    );
  }
}

async function check(tenant: Awaited<ReturnType<typeof h.createTenant>>, q: Query) {
  const res = await tenant.as.post(`/api/companies/${tenant.company.id}/invoices/check-similar`, q);
  expect(res.status, res.text).toBe(200);
  return res.body as {
    hasSimilar: boolean;
    similarInvoices: Array<Record<string, unknown> & { number: string }>;
  };
}

describe("T-662 invoice check-similar runs in SQL", () => {
  it("matches the old rule, each condition broken once, and keeps the response shape", async () => {
    const tenant = await h.createTenant();
    await seed(tenant.company.id, FIXTURES);

    const body = await check(tenant, BASE);
    const numbers = body.similarInvoices.map((i) => i.number).sort();
    expect(numbers).toEqual(["M-ALL", "M-AMT-DATE", "M-CUST-AMT", "M-CUST-DATE", "M-DATE-7D"]);
    expect(body.hasSimilar).toBe(true);
    expect(Object.keys(body.similarInvoices[0]).sort()).toEqual([
      "customerName",
      "date",
      "id",
      "number",
      "status",
      "total",
    ]);
    const first = body.similarInvoices.find((i) => i.number === "M-ALL")!;
    expect(first.total).toBe(1050);
    expect(first.status).toBe("draft");
    expect(first.date).toBe("2026-03-12T00:00:00.000Z");

    // Parity with the previous Node rule over a spread of requests.
    for (const q of QUERIES) {
      // The old route returned the first five of the matches in date-descending order, so the
      // oracle keeps every match and the route must return the newest five of them.
      const matched = FIXTURES.filter((fx) => oracleMatches(fx, q)).sort((x, y) =>
        y.date.localeCompare(x.date)
      );
      const res = await check(tenant, q);
      const got = res.similarInvoices.map((i) => i.number);
      expect(got.length, JSON.stringify(q)).toBe(Math.min(5, matched.length));
      const cutoff = matched[Math.min(5, matched.length) - 1]?.date;
      const mustHave = matched.filter((fx) => fx.date > cutoff).map((fx) => fx.number);
      const allowed = matched.filter((fx) => fx.date >= cutoff).map((fx) => fx.number);
      for (const n of mustHave) expect(got, JSON.stringify(q)).toContain(n);
      for (const n of got) expect(allowed, JSON.stringify(q)).toContain(n);
      expect(res.hasSimilar).toBe(matched.length > 0);
    }
  });

  it("never returns another company's invoice", async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    await seed(a.company.id, [
      { number: "A-ONLY", customer: "Acme Trading", total: 1000, date: "2026-03-10T00:00:00" },
    ]);
    await seed(b.company.id, [
      { number: "B-ONLY", customer: "Acme Trading", total: 1000, date: "2026-03-10T00:00:00" },
    ]);
    const forA = await check(a, BASE);
    expect(forA.similarInvoices.map((i) => i.number)).toEqual(["A-ONLY"]);
    const forB = await check(b, BASE);
    expect(forB.similarInvoices.map((i) => i.number)).toEqual(["B-ONLY"]);
    const empty = await h.createTenant();
    expect(await check(empty, BASE)).toEqual({ hasSimilar: false, similarInvoices: [] });
  });

  it("returns at most five, newest first", async () => {
    const tenant = await h.createTenant();
    const rows: Fixture[] = [];
    for (let day = 1; day <= 8; day++) {
      rows.push({
        number: `L-${day}`,
        customer: "Acme Trading",
        total: 1000,
        date: `2026-03-${String(day + 5).padStart(2, "0")}T00:00:00`,
      });
    }
    await seed(tenant.company.id, rows);
    const body = await check(tenant, BASE);
    expect(body.similarInvoices.map((i) => i.number)).toEqual(["L-8", "L-7", "L-6", "L-5", "L-4"]);
  });
});
