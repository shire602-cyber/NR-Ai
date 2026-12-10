/**
 * T-2006: the compliance calendar decides VAT period completion exactly as the VAT autopilot does.
 * A period is completed when ITS OWN return (keyed by start AND end, `lifecycleKey`) is filed, or
 * when a filed return (or contiguous run of them) contains it (`makeCoveringReturnId`). A return
 * that merely ends on the same day (monthly March vs the quarter ending 31 Mar) is not the
 * period's own. Covers the yearly build, the historic build, the live list and the stored rows.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
let NOW = new Date("2026-12-09T08:00:00Z");

beforeEach(() => {
  NOW = new Date("2026-12-09T08:00:00Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

type T = Awaited<ReturnType<typeof tenant>>;

async function tenant(frequency: "Monthly" | "Quarterly") {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: frequency,
      vat_period_start_month: 1,
    },
  });
  await h.sql(
    `UPDATE companies SET created_at = '2025-01-01T00:00:00Z'::timestamptz,
            tax_registration_date = NULL WHERE id = $1`,
    [t.company.id]
  );
  return t;
}

async function insertReturn(
  t: T,
  start: string,
  end: string,
  stagger: "monthly" | "quarterly",
  status: "filed" | "draft" = "filed",
  reference: string | null = status === "filed" ? "ET-REF" : null
): Promise<string> {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO vat_returns
       (company_id, period_start, period_end, due_date, status, fta_reference_number,
        box12_total_due_tax, created_by, vat_stagger)
     VALUES ($1, $2::timestamptz, $3::timestamptz, $3::date, $4, $5, 10, $6, $7)
     RETURNING id`,
    [
      t.company.id,
      `${start}T00:00:00.000Z`,
      `${end}T23:59:59.999Z`,
      status,
      reference,
      t.user.id,
      stagger,
    ]
  );
  return rows[0].id;
}

const svc = () => import("../../server/services/compliance-obligations.service");

async function stored(t: T) {
  const rows = await h.sql<{
    obligation_key: string;
    status: string;
    related_entity_id: string | null;
    completed_at: string | null;
  }>(
    `SELECT obligation_key, status, related_entity_id, completed_at::text AS completed_at
       FROM compliance_calendar WHERE company_id = $1 AND obligation_type = 'vat_return'`,
    [t.company.id]
  );
  return Object.fromEntries(rows.map((r) => [r.obligation_key, r]));
}

async function yearSpecs(t: T, year = 2026) {
  const { buildObligationSpecs } = await svc();
  const specs = await buildObligationSpecs(t.company.id, year);
  return Object.fromEntries(specs.filter((s) => s.type === "vat_return").map((s) => [s.key, s]));
}

async function generate(t: T, now = NOW) {
  const { generateObligations } = await svc();
  await generateObligations(t.company.id, Number(now.toISOString().slice(0, 4)), now, {
    includeHistoricVat: true,
  });
}

async function live(t: T, now = NOW) {
  const { listCalendar } = await svc();
  const rows = await listCalendar(t.company.id, { now });
  return Object.fromEntries(
    rows.filter((r) => r.obligationType === "vat_return").map((r) => [r.obligationKey!, r])
  );
}

it("quarterly to monthly with a filed quarter: its months are completed everywhere", async () => {
  const t = await tenant("Monthly");
  const q1 = await insertReturn(t, "2026-01-01", "2026-03-31", "quarterly");
  const months = ["vat:2026-01-31", "vat:2026-02-28", "vat:2026-03-31"];

  const specs = await yearSpecs(t);
  for (const k of months) {
    expect(specs[k].completed, k).toBe(true);
    expect(specs[k].relatedEntityId, k).toBe(q1);
    expect(specs[k].detail).toBe("Covered by the filed VAT return");
  }
  expect(specs["vat:2026-04-30"].completed).toBe(false);

  // Live list before anything is stored.
  const preview = await live(t);
  for (const k of months) expect(preview[k].status, k).toBe("completed");
  expect(preview["vat:2026-04-30"].status).not.toBe("completed");

  // Stored rows.
  await generate(t);
  const rows = await stored(t);
  for (const k of months) {
    expect(rows[k].status, k).toBe("completed");
    expect(rows[k].related_entity_id, k).toBe(q1);
    expect(rows[k].completed_at, k).not.toBeNull();
  }
  expect(rows["vat:2026-04-30"].status).not.toBe("completed");
  const after = await live(t);
  expect(after["vat:2026-02-28"].status).toBe("completed");
});

it("historic build: months of an older filed quarter are completed, the neighbours stay open", async () => {
  NOW = new Date("2026-02-09T08:00:00Z");
  vi.setSystemTime(NOW);
  const t = await tenant("Monthly");
  const q3 = await insertReturn(t, "2025-07-01", "2025-09-30", "quarterly");
  const { buildHistoricVatSpecs } = await svc();
  const { specs } = await buildHistoricVatSpecs(t.company.id, NOW);
  const byKey = Object.fromEntries(specs.map((s) => [s.key, s]));
  for (const k of ["vat:2025-07-31", "vat:2025-08-31", "vat:2025-09-30"]) {
    expect(byKey[k].completed, k).toBe(true);
    expect(byKey[k].relatedEntityId, k).toBe(q3);
  }
  for (const k of ["vat:2025-06-30", "vat:2025-10-31"]) {
    expect(byKey[k].completed, k).toBe(false);
  }

  await generate(t, NOW);
  const rows = await stored(t);
  // Older completed periods are not stored (the default view hides them); open ones are.
  expect(rows["vat:2025-08-31"]).toBeUndefined();
  expect(rows["vat:2025-10-31"]).toBeDefined();
  expect(rows["vat:2025-10-31"].status).not.toBe("completed");

  // The default view hides older completed periods but shows the open ones.
  const list = await live(t, NOW);
  expect(list["vat:2025-08-31"]).toBeUndefined();
  expect(list["vat:2025-06-30"]).toBeDefined();
});

it("a draft quarter, or a filed quarter without an FTA reference, does not complete its months", async () => {
  const t = await tenant("Monthly");
  const draft = await insertReturn(t, "2026-01-01", "2026-03-31", "quarterly", "draft");
  const noRef = await insertReturn(t, "2026-04-01", "2026-06-30", "quarterly", "filed", null);
  const specs = await yearSpecs(t);
  for (const k of [
    "vat:2026-01-31",
    "vat:2026-02-28",
    "vat:2026-03-31",
    "vat:2026-04-30",
    "vat:2026-05-31",
    "vat:2026-06-30",
  ]) {
    expect(specs[k].completed, k).toBe(false);
    expect(specs[k].relatedEntityId, k).toBeNull();
    expect(specs[k].detail).toBe("No VAT return prepared yet");
  }
  await generate(t);
  const rows = await stored(t);
  for (const k of ["vat:2026-03-31", "vat:2026-06-30"]) {
    expect(rows[k].status, k).not.toBe("completed");
    expect(rows[k].completed_at, k).toBeNull();
  }
  expect([draft, noRef].length).toBe(2);
});

it("case A: monthly to quarterly, Jan and Mar filed but not Feb: the quarter stays open", async () => {
  const t = await tenant("Quarterly");
  await insertReturn(t, "2026-01-01", "2026-01-31", "monthly");
  await insertReturn(t, "2026-03-01", "2026-03-31", "monthly");
  const specs = await yearSpecs(t);
  expect(specs["vat:2026-03-31"].completed).toBe(false);
  expect(specs["vat:2026-03-31"].relatedEntityId).toBeNull();
  const preview = await live(t);
  expect(preview["vat:2026-03-31"].status).not.toBe("completed");
  await generate(t);
  const rows = await stored(t);
  expect(rows["vat:2026-03-31"].status).not.toBe("completed");
  expect(rows["vat:2026-03-31"].completed_at).toBeNull();
});

it("case B: quarterly to monthly, Q1 filed plus a draft March-only return: March stays open", async () => {
  const t = await tenant("Monthly");
  await insertReturn(t, "2026-01-01", "2026-03-31", "quarterly");
  const marDraft = await insertReturn(t, "2026-03-01", "2026-03-31", "monthly", "draft");
  const specs = await yearSpecs(t);
  expect(specs["vat:2026-01-31"].completed).toBe(true);
  expect(specs["vat:2026-02-28"].completed).toBe(true);
  // March's own return is the draft: it is not completed, and the row points at the draft.
  expect(specs["vat:2026-03-31"].completed).toBe(false);
  expect(specs["vat:2026-03-31"].relatedEntityId).toBe(marDraft);
  expect(specs["vat:2026-03-31"].detail).toBe("Return status: draft");
  await generate(t);
  const rows = await stored(t);
  expect(rows["vat:2026-03-31"].status).not.toBe("completed");
  expect(rows["vat:2026-03-31"].related_entity_id).toBe(marDraft);
  expect(rows["vat:2026-02-28"].status).toBe("completed");
});

it("removing or un-filing the covering return reopens the months on regeneration", async () => {
  const t = await tenant("Monthly");
  const q1 = await insertReturn(t, "2026-01-01", "2026-03-31", "quarterly");
  await generate(t);
  expect((await stored(t))["vat:2026-02-28"].status).toBe("completed");

  // Un-file it.
  await h.sql(
    `UPDATE vat_returns SET status = 'draft', fta_reference_number = NULL WHERE id = $1`,
    [q1]
  );
  await generate(t);
  let rows = await stored(t);
  expect(rows["vat:2026-02-28"].status).not.toBe("completed");
  expect(rows["vat:2026-02-28"].completed_at).toBeNull();
  expect(rows["vat:2026-02-28"].related_entity_id).toBeNull();

  // File it again, then remove it.
  await h.sql(
    `UPDATE vat_returns SET status = 'filed', fta_reference_number = 'ET-REF' WHERE id = $1`,
    [q1]
  );
  await generate(t);
  expect((await stored(t))["vat:2026-01-31"].status).toBe("completed");
  await h.sql(`DELETE FROM vat_returns WHERE id = $1`, [q1]);
  await generate(t);
  rows = await stored(t);
  expect(rows["vat:2026-01-31"].status).not.toBe("completed");
  expect(rows["vat:2026-01-31"].completed_at).toBeNull();
  expect(rows["vat:2026-01-31"].related_entity_id).toBeNull();
});

it("a month dismissed as filed elsewhere that a filed quarter covers becomes completed, with an audit row naming the return", async () => {
  const t = await tenant("Monthly");
  await h.sql(
    `INSERT INTO compliance_calendar
       (company_id, event_type, description, event_date, status, source, obligation_key,
        obligation_type, period_start, period_end)
     VALUES ($1, 'vat_filing', 'VAT return', '2026-03-28'::date, 'dismissed', 'generated',
             'vat:2026-02-28', 'vat_return', '2026-02-01'::date, '2026-02-28'::date)`,
    [t.company.id]
  );
  const q1 = await insertReturn(t, "2026-01-01", "2026-03-31", "quarterly");
  await generate(t);
  const rows = await stored(t);
  expect(rows["vat:2026-02-28"]).toMatchObject({ status: "completed", related_entity_id: q1 });
  const audits = await h.sql<{ details: string }>(
    `SELECT details FROM audit_logs
      WHERE company_id = $1 AND action = 'compliance_obligation.dismissal_superseded'`,
    [t.company.id]
  );
  expect(audits).toHaveLength(1);
  expect(JSON.parse(audits[0].details).relatedEntityId).toBe(q1);
});

it("another tenant's filed quarter does not complete this tenant's months", async () => {
  const a = await tenant("Monthly");
  const b = await tenant("Monthly");
  const bq1 = await insertReturn(b, "2026-01-01", "2026-03-31", "quarterly");
  const specsA = await yearSpecs(a);
  for (const k of ["vat:2026-01-31", "vat:2026-02-28", "vat:2026-03-31"]) {
    expect(specsA[k].completed, k).toBe(false);
    expect(specsA[k].relatedEntityId, k).toBeNull();
  }
  await generate(a);
  await generate(b);
  const rowsA = await stored(a);
  expect(rowsA["vat:2026-02-28"].status).not.toBe("completed");
  expect(rowsA["vat:2026-02-28"].related_entity_id).toBeNull();
  expect((await stored(b))["vat:2026-02-28"]).toMatchObject({
    status: "completed",
    related_entity_id: bq1,
  });
});
