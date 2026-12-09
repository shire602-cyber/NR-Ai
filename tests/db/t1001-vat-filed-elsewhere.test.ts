/**
 * T-1001: a VAT period the user dismissed on the compliance calendar ("filed elsewhere") is not
 * still to file: listDueDates skips it (and it is no gap), listPeriodsForCompany marks it, and
 * undoing the dismissal makes it due again. Containment and the gap-pick rule are unchanged.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const NOW = new Date("2026-04-10T00:00:00Z");

async function tenant() {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Monthly",
      vat_period_start_month: 1,
    },
  });
  await h.sql(
    `UPDATE companies SET created_at = '2026-01-01T00:00:00Z', tax_registration_date = NULL
     WHERE id = $1`,
    [t.company.id]
  );
  await h.sql(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, '2026-03-01T00:00:00.000Z', '2026-03-31T23:59:59.999Z', '2026-04-28',
             'filed', 'ET-MAR', 10, $2, 'monthly')`,
    [t.company.id, t.user.id]
  );
  return t;
}

async function setCalendar(
  t: Awaited<ReturnType<typeof tenant>>,
  start: string,
  end: string,
  status: "dismissed" | "upcoming"
) {
  await h.sql(
    `INSERT INTO compliance_calendar
       (company_id, event_type, description, event_date, status, source, obligation_key,
        obligation_type, period_start, period_end)
     VALUES ($1, 'vat_filing', 'VAT return', $3::date, $4, 'generated', $5, 'vat_return',
             $2::date, $3::date)
     ON CONFLICT (company_id, obligation_key) WHERE obligation_key IS NOT NULL
     DO UPDATE SET status = EXCLUDED.status`,
    [t.company.id, start, end, status, `vat:${end}`]
  );
}

async function due(t: Awaited<ReturnType<typeof tenant>>) {
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const dues = await listDueDates([t.company.id], NOW);
  return dues.find((d) => d.companyId === t.company.id);
}

it("T-1001: Jan and Feb dismissed -> the due row moves on and is not overdue", async () => {
  const t = await tenant();
  expect((await due(t))?.periodEnd.toISOString().slice(0, 10)).toBe("2026-01-31");
  await setCalendar(t, "2026-01-01", "2026-01-31", "dismissed");
  await setCalendar(t, "2026-02-01", "2026-02-28", "dismissed");
  const mine = await due(t);
  expect(mine?.periodEnd.toISOString().slice(0, 10)).not.toBe("2026-01-31");
  expect(mine?.periodEnd.toISOString().slice(0, 10)).not.toBe("2026-02-28");
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-04-30");
  expect(mine?.daysUntilDue).toBeGreaterThan(0);
});

it("T-1001: only Jan dismissed -> Feb is the gap", async () => {
  const t = await tenant();
  await setCalendar(t, "2026-01-01", "2026-01-31", "dismissed");
  const mine = await due(t);
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-02-28");
  expect(mine?.daysUntilDue).toBeLessThan(0);
});

it("T-1001: undoing the dismissal makes Jan due again", async () => {
  const t = await tenant();
  await setCalendar(t, "2026-01-01", "2026-01-31", "dismissed");
  await setCalendar(t, "2026-02-01", "2026-02-28", "dismissed");
  await setCalendar(t, "2026-01-01", "2026-01-31", "upcoming");
  const mine = await due(t);
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-01-31");
  expect(mine?.daysUntilDue).toBeLessThan(0);
});

it("T-1001: another company's dismissal does not apply", async () => {
  const a = await tenant();
  const b = await tenant();
  await setCalendar(b, "2026-01-01", "2026-01-31", "dismissed");
  expect((await due(a))?.periodEnd.toISOString().slice(0, 10)).toBe("2026-01-31");
});

it("T-1001: listPeriodsForCompany marks dismissed periods and nothing else", async () => {
  const t = await tenant();
  await setCalendar(t, "2026-01-01", "2026-01-31", "dismissed");
  await setCalendar(t, "2026-02-01", "2026-02-28", "dismissed");
  const { listPeriodsForCompany } = await import("../../server/services/vat-autopilot.service");
  const flag = async () => {
    const periods = await listPeriodsForCompany(t.company.id, NOW);
    return Object.fromEntries(
      periods.map((p) => [p.periodEnd.slice(0, 10), p.dismissedAsFiledElsewhere])
    );
  };
  const marked = await flag();
  expect(marked["2026-01-31"]).toBe(true);
  expect(marked["2026-02-28"]).toBe(true);
  expect(marked["2026-03-31"]).toBe(false);
  const periods = await listPeriodsForCompany(t.company.id, NOW);
  const jan = periods.find((p) => p.periodEnd.startsWith("2026-01-31"));
  expect(jan?.deadline.isOverdue).toBe(false);
  await setCalendar(t, "2026-01-01", "2026-01-31", "upcoming");
  expect((await flag())["2026-01-31"]).toBe(false);
});
