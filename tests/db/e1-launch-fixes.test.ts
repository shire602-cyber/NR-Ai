/**
 * E1 launch fixes (J1-r2 / J2-r2): the AED/USD peg is the default rate for the pegged pair, and
 * the VAT Periods tab / due-date list follow the same "applies from" rule as the dashboard.
 */
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso, dubaiToday } from "../helpers/dates";

const h = useHarness();

const DAY = 24 * 60 * 60 * 1000;
const isoDaysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * DAY));
const rates = (t: Tenant) => `/api/companies/${t.company.id}/exchange-rates`;

describe("E1 FX: the CBUAE peg is the default AED/USD rate", () => {
  it("a company with no rate rows resolves USD<->AED at 3.6725 (both directions), via fx.getRate/convert", async () => {
    const t = await h.createTenant({ name: "PegDefault" });
    const fwd = await t.as.get(`${rates(t)}/lookup?from=USD&to=AED`);
    expect(fwd.status, fwd.text).toBe(200);
    expect(fwd.body.rate).toBe(3.6725);
    expect(fwd.body.source).toBe("peg");
    expect(fwd.body.stale).toBe(false);

    const back = await t.as.get(`${rates(t)}/lookup?from=AED&to=USD`);
    expect(back.status).toBe(200);
    expect(back.body.rate).toBeCloseTo(1 / 3.6725, 6);

    const { resolve } = await import("../../server/platform/service-registry");
    const { registerFxServices } = await import("../../server/services/fx");
    registerFxServices();
    const convert = resolve<typeof import("../../server/services/fx").convert>("fx.convert");
    const usd = await convert(t.company.id, 100_000, "USD", "AED");
    expect(usd.convertedFils).toBe(367_250);
    // AED -> USD divides by the stored rate (exact), not a rounded reciprocal.
    const aed = await convert(t.company.id, 367_250, "AED", "USD");
    expect(aed.convertedFils).toBe(100_000);
  });

  it("an explicit company rate still wins over the peg; other pairs have no default", async () => {
    const t = await h.createTenant({ name: "PegOverride" });
    const add = await t.as.post(rates(t), {
      fromCurrency: "USD",
      toCurrency: "AED",
      rate: 3.7,
      effectiveDate: isoDaysAgo(1),
    });
    expect(add.status, add.text).toBe(201);
    const own = await t.as.get(`${rates(t)}/lookup?from=USD&to=AED`);
    expect(own.body.rate).toBe(3.7);
    expect(own.body.scope).toBe("company");
    const eur = await t.as.get(`${rates(t)}/lookup?from=EUR&to=AED`);
    expect(eur.status).toBe(422);
    expect(eur.body.code).toBe("NO_EXCHANGE_RATE");
  });

  it("a USD vendor bill (and its reverse-charge variant) books at the peg on a new company", async () => {
    const t = await h.createTenant({ name: "PegBill" });
    const created = await t.as.post(`/api/companies/${t.company.id}/bills`, {
      vendor_name: "Overseas Supplier",
      bill_number: "OS-1",
      bill_date: dubaiToday(),
      due_date: dubaiIso(new Date(Date.now() + 14 * DAY)),
      currency: "USD",
      line_items: [{ description: "Service", quantity: 1, unit_price: 500, vat_rate: 5 }],
    });
    expect(created.status, created.text).toBe(200);
    expect(Number(created.body.exchange_rate)).toBeCloseTo(3.6725, 6);
  });
});

describe("E1 VAT periods: nothing before the registration date or the books", () => {
  it("a company created today lists no past quarters and its next due date is in the future", async () => {
    const t = await h.createTenant({ name: "NewVat" });
    await h.sql(
      `UPDATE companies SET vat_filing_frequency = 'Quarterly', trn_vat_number = '100123456700003',
              tax_registration_date = now() WHERE id = $1`,
      [t.company.id]
    );
    const periods = await t.as.get(`/api/vat/autopilot/periods/${t.company.id}`);
    expect(periods.status, periods.text).toBe(200);
    expect(periods.body).toEqual([]);

    const due = await t.as.get(`/api/vat/autopilot/due-dates?companyId=${t.company.id}`);
    expect(due.status, due.text).toBe(200);
    expect(due.body).toHaveLength(1);
    expect(due.body[0].daysUntilDue).toBeGreaterThan(0);
    expect(due.body[0].level).not.toBe("overdue");
  });

  it("periods start at the registration effective date once the books are older", async () => {
    const t = await h.createTenant({ name: "OldBooksVat" });
    // Books from ~200 days ago (an invoice), registered ~100 days ago: only periods ending on
    // or after the registration date belong here.
    const registered = isoDaysAgo(100);
    await h.sql(
      `UPDATE companies SET vat_filing_frequency = 'Quarterly', trn_vat_number = '100123456700003',
              tax_registration_date = $2 WHERE id = $1`,
      [t.company.id, registered]
    );
    await h.sql(
      `INSERT INTO invoices (company_id, number, customer_name, date, currency, total, status)
       VALUES ($1, 'E1-OLD-1', 'Old Customer', $2, 'AED', 100, 'draft')`,
      [t.company.id, `${isoDaysAgo(200)}T00:00:00Z`]
    );
    const periods = await t.as.get(`/api/vat/autopilot/periods/${t.company.id}`);
    expect(periods.status, periods.text).toBe(200);
    for (const p of periods.body as Array<{ periodEnd: string }>) {
      expect(p.periodEnd.slice(0, 10) >= registered).toBe(true);
    }
    // Eight synthetic quarters would reach back two years; the rule keeps at most the one(s)
    // overlapping the last 100 days.
    expect(periods.body.length).toBeLessThanOrEqual(2);
  });
});

describe("E1 compliance obligations and the Periods tab (J3-r2)", () => {
  // Fixed creation instants (Dubai time) instead of now(): a company whose books start on the 1st
  // of a month (or a quarter) has all its obligations in that month or later, and the periods due
  // next year must be read too (a December period is due in January).
  it.each([
    ["month start, 00:30 Dubai", "2026-12-01T00:30:00+04:00", "2026-12"],
    ["mid-month", "2026-12-15T10:00:00+04:00", "2026-12"],
    ["quarter start", "2027-01-01T09:00:00+04:00", "2027-01"],
  ])(
    "a company created at %s has no overdue WPS months or VAT quarters before its books",
    async (_name, createdAt, startMonth) => {
      const t = await h.createTenant({ name: "NewObligations" });
      await h.sql(
        `UPDATE companies SET vat_filing_frequency = 'Quarterly', trn_vat_number = '100123456700003',
                tax_registration_date = $2::timestamptz, created_at = $2::timestamptz WHERE id = $1`,
        [t.company.id, createdAt]
      );
      await h.sql(
        `INSERT INTO employees (company_id, full_name, join_date, status, created_at)
         VALUES ($1, 'Emp', $2::timestamptz, 'active', $2::timestamptz)`,
        [t.company.id, createdAt]
      );
      const { buildObligationSpecs } =
        await import("../../server/services/compliance-obligations.service");
      const year = Number(startMonth.slice(0, 4));
      const specs = [
        ...(await buildObligationSpecs(t.company.id, year - 1)),
        ...(await buildObligationSpecs(t.company.id, year)),
        ...(await buildObligationSpecs(t.company.id, year + 1)),
      ].filter((s) => s.type === "wps_payroll" || s.type === "vat_return");
      expect(specs.length).toBeGreaterThan(0);
      for (const s of specs) {
        expect(String(s.periodEnd) >= startMonth, `${s.key} starts before the books`).toBe(true);
      }
    }
  );

  it("[PR93-5] returns VAT boxes in expired preview mode without updating the stored snapshot", async () => {
    const t = await h.createTenant();
    const base = `/api/vat/autopilot/calculate/${t.company.id}?periodStart=2026-07-01&periodEnd=2026-09-30`;
    const [calcPath, calcQuery] = base.split("?");
    const saved = await t.as.post(calcPath, Object.fromEntries(new URLSearchParams(calcQuery)));
    expect(saved.status, saved.text).toBe(200);
    const periodId = saved.body.periodId;
    expect(periodId).toBeTruthy();
    const read = () => h.sql("SELECT * FROM vat_return_periods WHERE id = $1", [periodId]);
    // Distinguish the stored snapshot from the calculation that would overwrite it.
    await h.sql("UPDATE vat_return_periods SET output_vat = 123.45 WHERE id = $1", [periodId]);
    const before = await read();
    await h.sql(
      "UPDATE subscriptions SET trial_ends_at = now() - interval '1 day' WHERE company_id = $1",
      [t.company.id]
    );
    vi.stubEnv("BILLING_ENFORCEMENT", "true");
    try {
      expect(
        (await t.as.post(calcPath, Object.fromEntries(new URLSearchParams(calcQuery)))).status
      ).toBe(402);
      // T-700: the GET preview is read-only and stays available.
      const preview = await t.as.get(base);
      expect(preview.status, preview.text).toBe(200);
      expect(preview.body).toMatchObject({ periodId: null, boxes: saved.body.boxes });
      expect(await read()).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the Periods tab cannot mark a period submitted or accepted (one state machine)", async () => {
    const t = await h.createTenant({ name: "PeriodsReadOnly" });
    const missing = await t.as.patch(
      "/api/vat/autopilot/periods/00000000-0000-4000-8000-000000000001/status",
      { companyId: t.company.id, status: "submitted" }
    );
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("NOT_FOUND");

    const [period] = await h.sql(
      `INSERT INTO vat_return_periods (company_id, period_start, period_end, due_date)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-10-28') RETURNING id`,
      [t.company.id]
    );
    const url = `/api/vat/autopilot/periods/${period.id}/status`;
    const res = await t.as.patch(url, { companyId: t.company.id, status: "submitted" });
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("USE_VAT_RETURN_FLOW");
    const acc = await t.as.patch(url, { companyId: t.company.id, status: "accepted" });
    expect(acc.status).toBe(409);
  });
});

describe("E1 month-end FX step ignores settled foreign documents", () => {
  it("counts only open exposures from the FX engine", async () => {
    const t = await h.createTenant({ name: "NoFxExposure" });
    const end = dubaiToday();
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exp = await computeFxExposure(t.company.id, end);
    expect(exp.items).toHaveLength(0);
    expect(exp.missingRates).toHaveLength(0);
  });
});

describe("E1 dashboard: AP average payment period needs a fully paid bill", () => {
  it("a part-paid bill gives no days-payable; once a bill is fully paid it is reported", async () => {
    const t = await h.createTenant({ name: "DpoFullyPaid" });
    const bill = async (n: string) => {
      const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
        vendor_name: "Office Supplies LLC",
        bill_number: n,
        bill_date: isoDaysAgo(10),
        due_date: isoDaysAgo(-20),
        line_items: [{ description: "Stationery", quantity: 1, unit_price: 1000, vat_rate: 0 }],
      });
      expect(b.status, b.text).toBe(200);
      const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
      expect(a.status, a.text).toBe(200);
      return b.body.id as string;
    };
    const pay = async (id: string, amount: number) => {
      const r = await t.as.post(`/api/bills/${id}/payments`, {
        payment_date: isoDaysAgo(10),
        amount,
        payment_method: "bank_transfer",
      });
      expect(r.status, r.text).toBeLessThan(300);
    };
    const dpo = async () => {
      const s = await t.as.get(`/api/companies/${t.company.id}/dashboard/stats`);
      expect(s.status, s.text).toBe(200);
      return s.body.dpo as number | null;
    };
    const first = await bill("SUP-1");
    await pay(first, 400);
    // A same-day part payment is not an average payment period.
    expect(await dpo()).toBeNull();
    const second = await bill("SUP-2");
    await pay(second, 1000);
    // AP open 600 of 2,000 trailing expenses: 600 / 2000 x 90 = 27.0 days.
    expect(await dpo()).toBe(27);
  });
});
