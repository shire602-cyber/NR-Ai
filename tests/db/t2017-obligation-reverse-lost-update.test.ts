/**
 * T-2017: the reverse of T-2014. generateObligations carries a snapshot 'dismissed' (or 'completed'
 * on a non-derived row) into the upsert; if the user reopens the row between the snapshot and the
 * upsert, the carried status must not overwrite it. Also: a dismissed row that a filed return
 * completes writes a system-actor audit row.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  vi.restoreAllMocks();
  restore?.();
  restore = null;
});

const VAT_KEY = "vat:2026-03-31";
const UBO_KEY = "ubo:2026";
const cols = {
  trn_vat_number: "100000000000003",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
  created_at: "2025-01-01T00:00:00Z",
};
const cal = (t: Tenant) => `/api/companies/${t.company.id}/compliance-calendar`;

async function row(t: Tenant, key: string) {
  const rows = await h.sql(
    `SELECT id, status FROM compliance_calendar WHERE company_id = $1 AND obligation_key = $2`,
    [t.company.id, key]
  );
  return rows[0] as { id: string; status: string };
}

async function setStatus(t: Tenant, key: string, status: string) {
  await h.sql(
    `UPDATE compliance_calendar SET status = $3 WHERE company_id = $1 AND obligation_key = $2`,
    [t.company.id, key, status]
  );
}

/** Run `after` right after the generateObligations snapshot SELECT returns. */
async function afterSnapshot(after: () => Promise<void>) {
  const { pool } = await import("../../server/db");
  const realQuery = pool.query.bind(pool) as (...a: any[]) => Promise<any>;
  const state = { fired: false };
  vi.spyOn(pool, "query").mockImplementation((async (...args: any[]) => {
    const result = await realQuery(...args);
    const text = typeof args[0] === "string" ? args[0] : "";
    if (!state.fired && text.includes("SELECT obligation_key, status, period_start::text")) {
      state.fired = true;
      await after();
    }
    return result;
  }) as any);
  return state;
}

async function generateNow(t: Tenant) {
  const { generateObligations } =
    await import("../../server/services/compliance-obligations.service");
  await generateObligations(t.company.id, 2026, new Date("2026-07-05T08:00:00Z"));
  vi.restoreAllMocks();
}

async function seed(t: Tenant) {
  const gen = await t.as.post(`${cal(t)}/generate`, { year: 2026 });
  expect(gen.status, gen.text).toBe(200);
  const { flushObligationRefreshes } =
    await import("../../server/routes/compliance-obligation-refresh");
  await flushObligationRefreshes();
}

describe("T-2017 reopen between the snapshot and the upsert", () => {
  it("an undone dismissal is not overwritten by the carried 'dismissed'", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    await setStatus(t, VAT_KEY, "dismissed"); // the snapshot will see 'dismissed'

    const state = await afterSnapshot(() => setStatus(t, VAT_KEY, "upcoming")); // the undo
    await generateNow(t);

    expect(state.fired).toBe(true);
    const after = await row(t, VAT_KEY);
    expect(after.status).not.toBe("dismissed");
    expect(["upcoming", "overdue"]).toContain(after.status);
  });

  it("a carried 'completed' on a non-derived row does not overwrite a reopened row", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    await setStatus(t, UBO_KEY, "completed"); // the user completed it; the snapshot sees that

    const state = await afterSnapshot(() => setStatus(t, UBO_KEY, "upcoming")); // then reopens
    await generateNow(t);

    expect(state.fired).toBe(true);
    const after = await row(t, UBO_KEY);
    expect(after.status).not.toBe("completed");
  });

  it("an unchanged carried dismissal still survives (no regression)", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    await setStatus(t, VAT_KEY, "dismissed");
    await setStatus(t, UBO_KEY, "completed");
    await generateNow(t);
    expect((await row(t, VAT_KEY)).status).toBe("dismissed");
    expect((await row(t, UBO_KEY)).status).toBe("completed");
  });
});

describe("T-2017 dismissed row completed by a filed return", () => {
  async function fileQ1(t: Tenant) {
    await h.sql(
      `INSERT INTO vat_returns
         (company_id, period_start, period_end, due_date, status, fta_reference_number,
          box12_total_due_tax, created_by, vat_stagger)
       VALUES ($1, '2026-01-01T00:00:00.000Z', '2026-03-31T23:59:59.999Z', '2026-04-28', 'filed',
               'ET-REF', 10, $2, 'quarterly')`,
      [t.company.id, t.user.id]
    );
  }
  const flipAudits = (t: Tenant) =>
    h.sql(
      `SELECT user_id, resource_id, details FROM audit_logs
        WHERE company_id = $1 AND action = 'compliance_obligation.dismissal_superseded'`,
      [t.company.id]
    );

  it("writes one system-actor audit row, and not again on the next run", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    await setStatus(t, VAT_KEY, "dismissed");
    await fileQ1(t);

    await generateNow(t);
    const start = await row(t, VAT_KEY);
    expect(start.status).toBe("completed");
    const audits = await flipAudits(t);
    expect(audits).toHaveLength(1);
    expect((audits[0] as { user_id: string | null }).user_id).toBeNull();
    expect((audits[0] as { resource_id: string }).resource_id).toBe(start.id);
    const d = JSON.parse((audits[0] as { details: string }).details);
    expect(d.before.status).toBe("dismissed");
    expect(d.after.status).toBe("completed");

    await generateNow(t);
    expect(await flipAudits(t)).toHaveLength(1);
  });

  it("a dismissal landing after the snapshot is also audited when the filing wins", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    await fileQ1(t);

    const state = await afterSnapshot(() => setStatus(t, VAT_KEY, "dismissed"));
    await generateNow(t);

    expect(state.fired).toBe(true);
    expect((await row(t, VAT_KEY)).status).toBe("completed");
    expect(await flipAudits(t)).toHaveLength(1);
  });

  it("an undone filing leaves the row open (the dismissal is not restored)", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    await setStatus(t, VAT_KEY, "dismissed");
    await fileQ1(t);
    await generateNow(t);
    expect((await row(t, VAT_KEY)).status).toBe("completed");

    await h.sql(`DELETE FROM vat_returns WHERE company_id = $1`, [t.company.id]);
    await generateNow(t);
    expect(["upcoming", "overdue"]).toContain((await row(t, VAT_KEY)).status);
  });
});

describe("T-2017 forward lost update on a non-derived completed row", () => {
  it("a completion made after the snapshot is not reopened by the fast path", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols });
    await seed(t);
    expect((await row(t, UBO_KEY)).status).not.toBe("completed");

    const state = await afterSnapshot(() => setStatus(t, UBO_KEY, "completed")); // the PATCH
    await generateNow(t);

    expect(state.fired).toBe(true);
    expect((await row(t, UBO_KEY)).status).toBe("completed");
  });
});

describe("T-2017 derived types in the upsert SQL", () => {
  it("lists every DERIVED_STATUS_TYPES value", async () => {
    const { UPSERT_OBLIGATION_SQL, DERIVED_STATUS_TYPES } =
      await import("../../server/services/compliance-obligations.service");
    for (const type of DERIVED_STATUS_TYPES) expect(UPSERT_OBLIGATION_SQL).toContain(`'${type}'`);
  });
});
