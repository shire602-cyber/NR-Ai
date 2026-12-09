/**
 * T-704: the return lifecycle is keyed by period start+end. A quarterly company that once filed
 * monthly holds a filed March return (2026-03-01..03-31) and a Q1 period (2026-01-01..03-31) with
 * the same end date; the March return must not stand in for Q1. The period detail also returns the
 * same numeric-string shape whether it reads the stored row or the finalised return.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

it("T-704: a filed monthly March return does not leak onto the quarterly Q1 period", async () => {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  await h.sql(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, '2026-03-01T00:00:00.000Z', '2026-03-31T23:59:59.999Z', '2026-04-28', 'filed',
             'ET-MARCH', 777.77, $2, 'monthly')
     RETURNING id`,
    [t.company.id, t.user.id]
  );

  const { loadReturnLifecycle, lifecycleKey } =
    await import("../../server/services/vat-autopilot.service");
  const map = (await loadReturnLifecycle([t.company.id])).get(t.company.id);
  expect([...(map?.keys() ?? [])]).toEqual(["2026-03-01|2026-03-31"]);
  expect(map?.get(lifecycleKey("2026-01-01T00:00:00.000Z", "2026-03-31T23:59:59.999Z"))).toBe(
    undefined
  );

  // Q1 period row (T-700: only the POST persists a draft snapshot; GET is a read-only preview).
  const calc = await t.as.post(`/api/vat/autopilot/calculate/${t.company.id}`, {
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
    frequency: "quarterly",
  });
  expect(calc.status, calc.text).toBe(200);
  const periodId = calc.body.periodId as string;
  expect(periodId).toBeTruthy();

  const list = await t.as.get(`/api/vat/autopilot/periods/${t.company.id}`);
  expect(list.status, list.text).toBe(200);
  const q1 = (list.body as any[]).find(
    (p) => p.periodStart.slice(0, 10) === "2026-01-01" && p.periodEnd.slice(0, 10) === "2026-03-31"
  );
  expect(q1).toBeTruthy();
  expect(q1.lifecycle).toBeNull();
  expect(q1.status).not.toBe("filed");
  expect(q1.outputVat).not.toBe(777.77);

  // Detail, stored-row branch: pg numeric strings, never the March return's figures.
  const stored = await t.as.get(`/api/vat/autopilot/periods/${t.company.id}/${periodId}`);
  expect(stored.status, stored.text).toBe(200);
  expect(typeof stored.body.output_vat).toBe("string");
  expect(Number(stored.body.output_vat)).not.toBe(777.77);

  // A stored period row with no synthetic slot still shows its own filed return: the March
  // return's own period row (monthly, older than the quarterly window's oldest end).
  const [oldRow] = await h.sql<{ id: string }>(
    `INSERT INTO vat_return_periods
       (company_id, period_start, period_end, due_date, status, frequency)
     VALUES ($1, '2020-03-01T00:00:00.000Z', '2020-03-31T23:59:59.999Z', '2020-04-28',
             'draft', 'monthly')
     RETURNING id`,
    [t.company.id]
  );
  await h.sql(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, '2020-03-01T00:00:00.000Z', '2020-03-31T23:59:59.999Z', '2020-04-28', 'filed',
             'ET-OLD', 55, $2, 'monthly')`,
    [t.company.id, t.user.id]
  );
  const list2 = await t.as.get(`/api/vat/autopilot/periods/${t.company.id}`);
  const old = (list2.body as any[]).find((p) => p.id === oldRow.id);
  expect(old?.lifecycle).toMatchObject({ filed: true });
  expect(old?.outputVat).toBe(55);

  // Due dates at a fixed clock. The filed March return ends on Q1's end but is not Q1's return:
  // whatever period is chosen, no lifecycle of another start+end is attached to it.
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const dues = await listDueDates([t.company.id], new Date("2026-04-10T00:00:00Z"));
  const mine = dues.find((d) => d.companyId === t.company.id);
  expect(mine).toBeTruthy();
  // T-795: a filed March month does not contain Q1 (January and February are unfiled), so Q1 is
  // still to file; it has no return of its own, and the filed March return is never attached to it.
  expect(mine?.periodEnd.toISOString().slice(0, 10)).toBe("2026-03-31");
  expect(mine?.lifecycle).toBeNull();

  // Detail, finalised branch: the Q1 return's own figures, in the same string shape.
  await h.sql(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, '2026-01-01T00:00:00.000Z', '2026-03-31T23:59:59.999Z', '2026-04-28', 'filed',
             'ET-Q1', 100, $2, 'quarterly')`,
    [t.company.id, t.user.id]
  );
  const finalised = await t.as.get(`/api/vat/autopilot/periods/${t.company.id}/${periodId}`);
  expect(finalised.status, finalised.text).toBe(200);
  expect(finalised.body.output_vat).toBe("100.00");
  expect(typeof finalised.body.input_vat).toBe("string");
  expect(typeof finalised.body.net_vat_payable).toBe("string");
});
