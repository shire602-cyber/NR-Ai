/**
 * T-186 (N-22): in a hard-locked period a fixed asset may only receive descriptive edits
 * (allowlist in fixed-assets.routes.ts). Anything else, alone or mixed in, is PERIOD_LOCKED.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function setup() {
  const t = await h.createTenant();
  const bank = await accountByCode(t, "1020");
  const r = await t.as.post(`/api/companies/${t.company.id}/fixed-assets`, {
    assetName: "Laptop",
    category: "Computer Equipment",
    purchaseDate: "2026-01-15",
    purchaseCost: 12000,
    usefulLifeYears: 5,
    paymentAccountId: bank.id,
  });
  expect(r.status, r.text).toBe(201);
  return { t, id: r.body.id as string };
}

async function lock(t: Tenant, type: "hard" | "soft" = "hard") {
  await h.sql(
    `INSERT INTO month_end_close (company_id, period_end, status, lock_type, lock_scope)
     VALUES ($1, '2026-01-31', 'locked', $2, 'through')`,
    [t.company.id, type]
  );
}

const row = async (id: string) =>
  (await h.sql(`SELECT * FROM fixed_assets WHERE id = $1`, [id]))[0] as Record<string, unknown>;
const jeCount = async (t: Tenant) =>
  Number(
    (
      await h.sql<{ n: string }>(
        `SELECT COUNT(*) AS n FROM journal_entries WHERE company_id = $1`,
        [t.company.id]
      )
    )[0].n
  );
const jlCount = async (t: Tenant) =>
  Number(
    (
      await h.sql<{ n: string }>(
        `SELECT COUNT(*) AS n FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
          WHERE je.company_id = $1`,
        [t.company.id]
      )
    )[0].n
  );
const DESCRIPTIVE_COLS = [
  "asset_name",
  "asset_name_ar",
  "location",
  "serial_number",
  "notes",
  "updated_at",
];
const withoutDescriptive = (r: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(r).filter(([k]) => !DESCRIPTIVE_COLS.includes(k)));
const events = async (id: string) =>
  Number(
    (
      await h.sql<{ n: string }>(
        `SELECT COUNT(*) AS n FROM fixed_asset_events WHERE asset_id = $1 AND event_type = 'updated'`,
        [id]
      )
    )[0].n
  );

describe("T-186 fixed-asset descriptive edits in a locked period", () => {
  it("allows rename, notes and location, saves them, writes the audit event and no journal", async () => {
    const { t, id } = await setup();
    await lock(t);
    const before = await jeCount(t);
    const linesBefore = await jlCount(t);
    const snap = await row(id);
    const e0 = await events(id);
    const r = await t.as.patch(`/api/fixed-assets/${id}`, {
      assetName: "Laptop Pro",
      assetNameAr: "حاسوب",
      notes: "Moved to HQ",
      location: "Dubai",
      serialNumber: "SN-1",
    });
    expect(r.status, r.text).toBe(200);
    const a = await row(id);
    expect(a.asset_name).toBe("Laptop Pro");
    expect(a.notes).toBe("Moved to HQ");
    expect(a.location).toBe("Dubai");
    expect(a.serial_number).toBe("SN-1");
    expect(a.asset_name_ar).toBe("حاسوب");
    expect(withoutDescriptive(a)).toEqual(withoutDescriptive(snap));
    expect(await events(id)).toBe(e0 + 1);
    expect(await jeCount(t)).toBe(before);
    expect(await jlCount(t)).toBe(linesBefore);
  });

  it("a draft Land asset keeps status, depreciability, category and NBV after a locked rename", async () => {
    const { t, id } = await setup();
    await h.sql(
      `UPDATE fixed_assets SET category = 'Land', status = 'draft', is_depreciable = true,
              useful_life_years = NULL WHERE id = $1`,
      [id]
    );
    await lock(t);
    const snap = await row(id);
    const r = await t.as.patch(`/api/fixed-assets/${id}`, { assetName: "Plot A" });
    expect(r.status, r.text).toBe(200);
    const a = await row(id);
    expect(a.asset_name).toBe("Plot A");
    expect(a.status).toBe("draft");
    expect(a.is_depreciable).toBe(true);
    expect(a.category).toBe("Land");
    expect(a.net_book_value).toEqual(snap.net_book_value);
    expect(withoutDescriptive(a)).toEqual(withoutDescriptive(snap));
  });

  it("a soft lock does not block a descriptive edit", async () => {
    const { t, id } = await setup();
    await lock(t, "soft");
    const r = await t.as.patch(`/api/fixed-assets/${id}`, { notes: "soft ok" });
    expect(r.status, r.text).toBe(200);
    expect((await row(id)).notes).toBe("soft ok");
  });

  it.each([
    ["cost", { purchaseCost: 13000 }],
    ["asset number", { assetNumber: "TAG-9" }],
    ["useful life", { usefulLifeYears: 6 }],
    ["salvage", { salvageValue: 100 }],
    ["method", { depreciationMethod: "declining_balance" }],
    ["date", { purchaseDate: "2026-01-20" }],
    ["category", { category: "Furniture" }],
    ["cost centre", { costCenterId: "00000000-0000-4000-8000-000000000001" }],
  ])("refuses %s with PERIOD_LOCKED and leaves the row unchanged", async (_n, body) => {
    const { t, id } = await setup();
    await lock(t);
    const before = await row(id);
    const r = await t.as.patch(`/api/fixed-assets/${id}`, body);
    expect(r.status, r.text).toBe(403);
    expect(r.body.code).toBe("PERIOD_LOCKED");
    expect(await row(id)).toEqual(before);
  });

  it("refuses a mixed payload whole", async () => {
    const { t, id } = await setup();
    await lock(t);
    const before = await row(id);
    const r = await t.as.patch(`/api/fixed-assets/${id}`, {
      assetName: "Renamed",
      purchaseCost: 13000,
    });
    expect(r.status, r.text).toBe(403);
    expect(r.body.code).toBe("PERIOD_LOCKED");
    expect(await row(id)).toEqual(before);
  });

  it("unlocked period: descriptive and financial edits both work", async () => {
    const { t, id } = await setup();
    const a = await t.as.patch(`/api/fixed-assets/${id}`, { assetName: "A", location: "X" });
    expect(a.status, a.text).toBe(200);
    const b = await t.as.patch(`/api/fixed-assets/${id}`, { usefulLifeYears: 6 });
    expect(b.status, b.text).toBe(200);
    expect((await row(id)).useful_life_years).toBe(6);
  });
});
