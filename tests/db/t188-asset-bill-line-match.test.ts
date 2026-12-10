/**
 * T-188: a bill's fixed assets are linked to their bill line by id (`source_bill_line_id`), so a
 * later asset rename (allowed since T-186) cannot send a supplier debit note to the wrong asset.
 * Rows without the link (legacy) still match on the line description.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function billWithTwoAssets(name: string) {
  const t = await h.createTenant({ name, planId: "professional" });
  const office = await accountByCode(t, "1210");
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Office Supplies LLC",
    vendor_trn: "100000000000029",
    bill_number: `T188-${name}`,
    bill_date: "2026-01-01",
    due_date: "2026-12-31",
    line_items: [
      { description: "Desk", quantity: 1, unit_price: 6000, vat_rate: 5, account_id: office.id },
      { description: "Chair", quantity: 1, unit_price: 2000, vat_rate: 5, account_id: office.id },
    ],
  });
  expect(b.status, b.text).toBe(200);
  expect((await t.as.post(`/api/bills/${b.body.id}/approve`, {})).status).toBe(200);
  const assets = await h.sql<{
    id: string;
    asset_name: string;
    source_bill_line_id: string | null;
  }>(
    `SELECT id, asset_name, source_bill_line_id FROM fixed_assets
      WHERE company_id = $1 AND source_bill_id = $2`,
    [t.company.id, b.body.id]
  );
  expect(assets).toHaveLength(2);
  const desk = assets.find((a) => a.asset_name === "Desk")!;
  const chair = assets.find((a) => a.asset_name === "Chair")!;
  return { t, office, billId: b.body.id as string, desk, chair };
}

const cost = async (id: string) =>
  Number(
    (
      await h.sql<{ c: string }>(
        `SELECT purchase_cost::text AS c FROM fixed_assets WHERE id = $1`,
        [id]
      )
    )[0].c
  );

async function rename(t: Tenant, id: string) {
  const r = await t.as.patch(`/api/fixed-assets/${id}`, { assetName: "Executive desk" });
  expect(r.status, r.text).toBe(200);
}

async function debitNote(t: Tenant, billId: string, accountId: string, description: string) {
  const dn = await t.as.post(`${base(t)}/debit-notes`, {
    bill_id: billId,
    note_date: "2026-02-10",
    reason: "Damaged on delivery",
    lines: [{ description, amount: 1000, vat_rate: 5, account_id: accountId }],
  });
  expect(dn.status, dn.text).toBeLessThan(300);
  return dn.body.id as string;
}

describe("T-188 fixed assets match bill lines by id", () => {
  it("links each asset to its bill line when the bill is approved", async () => {
    const { desk, chair } = await billWithTwoAssets("T188Link");
    expect(desk.source_bill_line_id).toBeTruthy();
    expect(chair.source_bill_line_id).toBeTruthy();
    expect(desk.source_bill_line_id).not.toBe(chair.source_bill_line_id);
  });

  it("a debit note on the Desk line reduces only the renamed Desk asset", async () => {
    const { t, office, billId, desk, chair } = await billWithTwoAssets("T188Rename");
    await rename(t, desk.id);
    await debitNote(t, billId, office.id, "Desk");
    expect(await cost(desk.id)).toBe(5000);
    expect(await cost(chair.id)).toBe(2000);
  });

  it("a debit note typed with the asset's current name still hits that asset", async () => {
    const { t, office, billId, desk, chair } = await billWithTwoAssets("T188CurName");
    await rename(t, desk.id);
    await debitNote(t, billId, office.id, "Executive desk");
    expect(await cost(desk.id)).toBe(5000);
    expect(await cost(chair.id)).toBe(2000);
  });

  it("a bill whose debit note re-costed an asset cannot be revised, and changes nothing", async () => {
    const { t, office, billId, desk, chair } = await billWithTwoAssets("T188Revise");
    await rename(t, desk.id);
    const noteId = await debitNote(t, billId, office.id, "Desk");
    expect(await cost(desk.id)).toBe(5000);
    const revision = {
      reason: "Vendor corrected the invoice",
      line_items: [
        { description: "Desk", quantity: 1, unit_price: 6000, vat_rate: 5, account_id: office.id },
        { description: "Chair", quantity: 1, unit_price: 2000, vat_rate: 5, account_id: office.id },
      ],
    };
    // T-1073: the note already reversed part of the bill, so revising under it is refused.
    const refused = await t.as.post(`/api/bills/${billId}/revise`, revision);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe("DEBIT_NOTE_ON_BILL");
    expect(await cost(desk.id)).toBe(5000);
    expect(await cost(chair.id)).toBe(2000);
    expect(
      await h.sql(`SELECT id FROM fixed_assets WHERE source_bill_id = $1`, [billId])
    ).toHaveLength(2);

    // The note re-costed an asset, so it cannot be voided either (existing guard).
    const voided = await t.as.post(`${base(t)}/debit-notes/${noteId}/void`, {
      reason: "Replaced by a corrected bill",
    });
    expect(voided.status, voided.text).toBe(409);
    expect(voided.body.code).toBe("DEBIT_NOTE_ASSET_RECOSTED");
    expect(voided.body.error ?? voided.body.message).toBe(
      "This debit note cannot be voided because it changed the cost of a fixed asset. Contact support."
    );
    expect(await cost(desk.id)).toBe(5000);
  });

  it("a bill revision keeps the renamed asset (same id, no duplicate draft)", async () => {
    const { t, office, billId, desk, chair } = await billWithTwoAssets("T188Revise2");
    await rename(t, desk.id);
    const revision = {
      reason: "Vendor corrected the invoice",
      line_items: [
        { description: "Desk", quantity: 1, unit_price: 6000, vat_rate: 5, account_id: office.id },
        { description: "Chair", quantity: 1, unit_price: 2000, vat_rate: 5, account_id: office.id },
      ],
    };
    const rev = await t.as.post(`/api/bills/${billId}/revise`, revision);
    expect(rev.status, rev.text).toBe(200);
    const rows = await h.sql<{ id: string; asset_name: string }>(
      `SELECT id, asset_name FROM fixed_assets WHERE source_bill_id = $1`,
      [billId]
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === desk.id)?.asset_name).toBe("Executive desk");
    expect(rows.some((r) => r.id === chair.id)).toBe(true);
    expect(await cost(desk.id)).toBe(6000);
    expect(await cost(chair.id)).toBe(2000);
  });

  it("legacy rows with no line link still match on the line description", async () => {
    const { t, office, billId, desk, chair } = await billWithTwoAssets("T188Legacy");
    await h.sql(`UPDATE fixed_assets SET source_bill_line_id = NULL WHERE source_bill_id = $1`, [
      billId,
    ]);
    await debitNote(t, billId, office.id, "Desk");
    expect(await cost(desk.id)).toBe(5000);
    expect(await cost(chair.id)).toBe(2000);
  });
});
