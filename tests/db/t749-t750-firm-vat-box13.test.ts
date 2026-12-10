/**
 * T-749 / T-750: firm VAT workpaper Box 13 import mirror and generated recovery-row delete.
 * T-749: explicit (preparer) Box 10 rows are the import recovery; the Box 3 offset heuristic is
 * only the fallback when none exist.
 * T-750: the generated Box 10 recovery row of a pulled import cannot be deleted (exclude instead).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
// Literal copy of IMPORT_RECOVERY_REASON: importing the service here would load server/db before the harness sets DATABASE_URL.
const IMPORT_RECOVERY_REASON = "Recoverable share of import VAT";

async function setup() {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "sharjah",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, {
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
  });
  expect(wp.status, wp.text).toBe(201);
  const base = `/api/companies/${t.company.id}/vat-workpapers/${wp.body.id}`;
  return { t, wpId: wp.body.id as string, base };
}

async function insertRow(
  t: Tenant,
  wpId: string,
  r: {
    category: string;
    box: string;
    taxable: number;
    vat: number;
    method: "manual" | "generated";
    docId?: string | null;
    status?: string;
    reason?: string | null;
    invoiceNumber?: string | null;
  }
): Promise<string> {
  const res = await h.sql<{ id: string }>(
    `INSERT INTO vat_workpaper_rows
       (workpaper_id, company_id, row_category, vat201_box, taxable_amount, vat_amount, status,
        source_method, source_document_type, source_document_id, created_by, vat_override_reason, document_date, invoice_number)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'2026-08-10',$13) RETURNING id`,
    [
      wpId,
      t.company.id,
      r.category,
      r.box,
      r.taxable,
      r.vat,
      r.status ?? "approved",
      r.method,
      r.docId ? "bill" : null,
      r.docId ?? null,
      t.user.id,
      r.reason ?? null,
      r.invoiceNumber ?? null,
    ]
  );
  return res[0].id;
}

describe("T-749 Box 13 import mirror", () => {
  it("explicit preparer Box 10 row replaces the heuristic when a partially recovered reverse charge sits alongside", async () => {
    const { t, wpId, base } = await setup();
    // Generated reverse-charge bill: Box 3 output 100, partial recovery Box 10 40.
    const rcBill = randomUUID();
    await insertRow(t, wpId, {
      category: "reverse_charge_output",
      box: "box3ReverseChargeAmount",
      taxable: 2000,
      vat: 100,
      method: "generated",
      docId: rcBill,
    });
    await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 800,
      vat: 40,
      method: "generated",
      docId: rcBill,
    });
    // Manual import 500 VAT + preparer Box 10 recovery 300.
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "manual",
    });
    await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 6000,
      vat: 300,
      method: "manual",
      reason: IMPORT_RECOVERY_REASON,
    });
    const detail = await t.as.get(base);
    expect(detail.status, detail.text).toBe(200);
    // Box 10 = 340 and no import mirror on top (old heuristic gave 340 + 260 = 600).
    expect(detail.body.totals.box10ReverseChargeVat).toBe(340);
    expect(detail.body.totals.box13RecoverableTax).toBe(340);
  });

  it("T-2010: an import_recovery row counts in Box 10 and Box 13 with no import mirror on top", async () => {
    const { t, wpId, base } = await setup();
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "manual",
    });
    await insertRow(t, wpId, {
      category: "import_recovery",
      box: "box10ReverseChargeAmount",
      taxable: 6000,
      vat: 300,
      method: "manual",
    });
    const detail = await t.as.get(base);
    expect(detail.status, detail.text).toBe(200);
    expect(detail.body.totals.box10ReverseChargeVat).toBe(300);
    expect(detail.body.totals.box13RecoverableTax).toBe(300);
  });

  it("T-2022: the per-document cap error names the paired import's invoice number when the partner has none", async () => {
    const { t, wpId, base } = await setup();
    const docId = randomUUID();
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "generated",
      docId,
      invoiceNumber: "IMP-2022-7",
    });
    const partner = await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 12000,
      vat: 600,
      method: "generated",
      docId,
      status: "draft",
      invoiceNumber: null,
    });
    const approve = await t.as.patch(`${base}/rows/${partner}`, { status: "approved" });
    expect(approve.status, approve.text).toBe(422);
    expect(approve.body.code).toBe("IMPORT_RECOVERY_EXCEEDS_IMPORT_VAT");
    expect(approve.text).toContain("IMP-2022-7");
  });

  it("T-2010: approved import_recovery VAT cannot exceed approved import VAT; status edits skip the rate check", async () => {
    const { t, wpId, base } = await setup();
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 100,
      method: "manual",
    });
    const rec = await insertRow(t, wpId, {
      category: "import_recovery",
      box: "box10ReverseChargeAmount",
      taxable: 6000,
      vat: 300,
      method: "manual",
      status: "draft",
    });
    const approve = await t.as.patch(`${base}/rows/${rec}`, { status: "approved" });
    expect(approve.status, approve.text).toBe(422);
    expect(approve.body.code).toBe("IMPORT_RECOVERY_EXCEEDS_IMPORT_VAT");
    // A stored off-rate row (e.g. legacy free-text override) can still change status / notes.
    const legacyRow = await insertRow(t, wpId, {
      category: "standard_expense",
      box: "box9ExpensesAmount",
      taxable: 100,
      vat: 90,
      method: "manual",
      status: "draft",
      reason: "legacy free text",
    });
    const notes = await t.as.patch(`${base}/rows/${legacyRow}`, { notes: "checked" });
    expect(notes.status, notes.text).toBe(200);
    const reRate = await t.as.patch(`${base}/rows/${legacyRow}`, { vatAmount: 80 });
    expect(reRate.status, reRate.text).toBe(422);
  });

  it("T-2010: PATCH of a generated row's amounts is rate checked; echoing sourceMethod is fine", async () => {
    const { t, wpId, base } = await setup();
    const id = await insertRow(t, wpId, {
      category: "standard_expense",
      box: "box9ExpensesAmount",
      taxable: 100,
      vat: 5,
      method: "generated",
      docId: randomUUID(),
      status: "draft",
    });
    const echo = await t.as.patch(`${base}/rows/${id}`, {
      sourceMethod: "generated",
      notes: "reviewed",
      vatAmount: 5,
    });
    expect(echo.status, echo.text).toBe(200);
    const bad = await t.as.patch(`${base}/rows/${id}`, { vatAmount: 5000 });
    expect(bad.status, bad.text).toBe(422);
  });

  it("T-2010: import_recovery is accepted by the row API as a partial share, not 5% checked", async () => {
    const { t, base } = await setup();
    const created = await t.as.post(`${base}/rows`, {
      rowCategory: "import_recovery",
      documentDate: "2026-08-10",
      taxableAmount: 10000,
      vatAmount: 300,
    });
    expect(created.status, created.text).toBe(201);
    // A free-text reason does not skip the 5% check on a reverse-charge input row.
    const bad = await t.as.post(`${base}/rows`, {
      rowCategory: "reverse_charge_input",
      documentDate: "2026-08-10",
      taxableAmount: 1000,
      vatAmount: 300,
      vatOverrideReason: "because I said so",
    });
    expect(bad.status, bad.text).toBe(422);
    expect(bad.body.code).toBe("VAT_RATE_MISMATCH");
    // The legacy reason still works on a reverse_charge_input row.
    const legacy = await t.as.post(`${base}/rows`, {
      rowCategory: "reverse_charge_input",
      documentDate: "2026-08-10",
      taxableAmount: 1000,
      vatAmount: 30,
      vatOverrideReason: IMPORT_RECOVERY_REASON,
    });
    expect(legacy.status, legacy.text).toBe(201);
    // Over-claim: import_recovery VAT above 5% of its taxable value is refused.
    const overclaim = await t.as.post(`${base}/rows`, {
      rowCategory: "import_recovery",
      documentDate: "2026-08-10",
      taxableAmount: 0,
      vatAmount: 50000,
    });
    expect(overclaim.status, overclaim.text).toBe(422);
    // A client cannot mark a row as engine-generated, on create or PATCH.
    const gen = await t.as.post(`${base}/rows`, {
      rowCategory: "standard_expense",
      documentDate: "2026-08-10",
      taxableAmount: 100,
      vatAmount: 900,
      sourceMethod: "generated",
    });
    expect(gen.status, gen.text).toBe(400);
    const genPatch = await t.as.patch(`${base}/rows/${created.body.id}`, {
      sourceMethod: "generated",
    });
    expect(genPatch.status, genPatch.text).toBe(400);
  });

  it("untagged ticket scenario: generated reverse charge no longer absorbs the preparer Box 10 row (Box 13 = 540)", async () => {
    const { t, wpId, base } = await setup();
    const rcBill = randomUUID();
    await insertRow(t, wpId, {
      category: "reverse_charge_output",
      box: "box3ReverseChargeAmount",
      taxable: 2000,
      vat: 100,
      method: "generated",
      docId: rcBill,
    });
    await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 800,
      vat: 40,
      method: "generated",
      docId: rcBill,
    });
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "manual",
    });
    await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 6000,
      vat: 300,
      method: "manual",
    });
    const detail = await t.as.get(base);
    expect(detail.status, detail.text).toBe(200);
    // Box 10 = 340, mirror = 500 - 300 = 200.
    expect(detail.body.totals.box13RecoverableTax).toBe(540);
  });

  it("an untagged manual services reverse charge next to a manual import keeps the full mirror", async () => {
    const { t, wpId, base } = await setup();
    await insertRow(t, wpId, {
      category: "reverse_charge_output",
      box: "box3ReverseChargeAmount",
      taxable: 2000,
      vat: 100,
      method: "manual",
    });
    await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 2000,
      vat: 100,
      method: "manual",
    });
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "manual",
    });
    const detail = await t.as.get(base);
    expect(detail.status, detail.text).toBe(200);
    expect(detail.body.totals.box13RecoverableTax).toBe(600);
    expect(detail.body.totals.box14PayableTax).toBe(0);
  });
});

describe("T-750 generated recovery row delete", () => {
  it("refuses to delete the generated Box 10 row of a pulled import (409); preparer rows stay deletable", async () => {
    const { t, wpId, base } = await setup();
    const doc = randomUUID();
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "generated",
      docId: doc,
    });
    const recovery = await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 5000,
      vat: 250,
      method: "generated",
      docId: doc,
    });
    const del = await t.as.delete(`${base}/rows/${recovery}`);
    expect(del.status, del.text).toBe(409);
    const left = await h.sql(`SELECT 1 FROM vat_workpaper_rows WHERE id = $1`, [recovery]);
    expect(left).toHaveLength(1);
    const detail = await t.as.get(base);
    expect(detail.body.totals.box13RecoverableTax).toBe(250);

    // Excluding is the supported path and keeps the pairing (no 100% mirror).
    await h.sql(`UPDATE vat_workpaper_rows SET status = 'excluded' WHERE id = $1`, [recovery]);
    const after = await t.as.get(base);
    expect(after.body.totals.box13RecoverableTax).toBe(0);

    // A preparer-entered Box 10 row is still deletable.
    const manual = await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 100,
      vat: 5,
      method: "manual",
    });
    const ok = await t.as.delete(`${base}/rows/${manual}`);
    expect(ok.status, ok.text).toBe(200);
  });

  it("refuses PATCH changes to the pairing fields of generated rows (409) and deleting the import while the recovery row exists", async () => {
    const { t, wpId, base } = await setup();
    const doc = randomUUID();
    const importRow = await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "generated",
      docId: doc,
    });
    const recovery = await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 5000,
      vat: 250,
      method: "generated",
      docId: doc,
    });
    for (const [id, body] of [
      [recovery, { sourceDocumentId: null }],
      [recovery, { rowCategory: "standard_expense", emirate: "dubai" }],
      [importRow, { sourceMethod: "ocr" }],
    ] as const) {
      const r = await t.as.patch(`${base}/rows/${id}`, body);
      expect(r.status, r.text).toBe(409);
    }
    const rows = await h.sql<{ c: string; m: string; d: string | null }>(
      `SELECT row_category AS c, source_method AS m, source_document_id AS d
         FROM vat_workpaper_rows WHERE workpaper_id = $1 ORDER BY row_category`,
      [wpId]
    );
    expect(rows.map((x) => [x.c, x.m, x.d])).toEqual([
      ["import", "generated", doc],
      ["reverse_charge_input", "generated", doc],
    ]);
    const del = await t.as.delete(`${base}/rows/${importRow}`);
    expect(del.status, del.text).toBe(409);
  });
});

describe("T-2012 pulled import pair", () => {
  it("cap and totals follow the approved partner only (driven through refreshWorkpaperTotals)", async () => {
    const { t, wpId, base } = await setup();
    const doc = randomUUID();
    const importRow = await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "generated",
      docId: doc,
    });
    const partner = await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 10000,
      vat: 500,
      method: "generated",
      docId: doc,
    });
    const manual = await insertRow(t, wpId, {
      category: "import_recovery",
      box: "box10ReverseChargeAmount",
      taxable: 6000,
      vat: 300,
      method: "manual",
      status: "draft",
    });
    // Partner approved consumes the import's headroom: approving the manual row is refused.
    const blocked = await t.as.patch(`${base}/rows/${manual}`, { status: "approved" });
    expect(blocked.status, blocked.text).toBe(422);
    // Excluding the partner frees the headroom (no dead end).
    const ex = await t.as.patch(`${base}/rows/${partner}`, { status: "excluded" });
    expect(ex.status, ex.text).toBe(200);
    const ok = await t.as.patch(`${base}/rows/${manual}`, { status: "approved" });
    expect(ok.status, ok.text).toBe(200);
    // Excluding the import while the recovery partner stays approved drops the partner too.
    await h.sql(`UPDATE vat_workpaper_rows SET status = 'draft' WHERE id = $1`, [manual]);
    await h.sql(`UPDATE vat_workpaper_rows SET status = 'approved' WHERE id = $1`, [partner]);
    const exImport = await t.as.patch(`${base}/rows/${importRow}`, { status: "excluded" });
    expect(exImport.status, exImport.text).toBe(200);
    const detail = await t.as.get(base);
    expect(detail.body.totals.box6ImportsVat).toBe(0);
    expect(detail.body.totals.box10ReverseChargeVat).toBe(0);
    expect(detail.body.totals.box13RecoverableTax).toBe(0);
    const snap = detail.body.workpaper.totalsSnapshot;
    expect(snap.box6ImportsVat).toBe(0);
    expect(snap.box10ReverseChargeVat).toBe(0);
    expect(snap.box13RecoverableTax).toBe(0);
  });

  it("generating the return sees an excluded import and drops its approved partner", async () => {
    const { t, wpId, base } = await setup();
    const doc = randomUUID();
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "generated",
      docId: doc,
      status: "excluded",
    });
    await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 10000,
      vat: 500,
      method: "generated",
      docId: doc,
    });
    const prepared = await t.as.patch(`${base}/status`, { status: "prepared" });
    expect(prepared.status, prepared.text).toBe(200);
    const gen = await t.as.post(`${base}/generate-return`, {});
    expect(gen.status, gen.text).toBe(200);
    expect(gen.body.totals.box10ReverseChargeVat).toBe(0);
    expect(gen.body.totals.box13RecoverableTax).toBe(0);
    expect(gen.body.totals.box6ImportsVat).toBe(0);
  });

  it("bulk approve-all with an over-cap generated partner is 422 and names the document", async () => {
    const { t, wpId, base } = await setup();
    const doc = randomUUID();
    await insertRow(t, wpId, {
      category: "import",
      box: "box6ImportsAmount",
      taxable: 10000,
      vat: 500,
      method: "generated",
      docId: doc,
      status: "draft",
      invoiceNumber: "IMP-2012-1",
    });
    await insertRow(t, wpId, {
      category: "reverse_charge_input",
      box: "box10ReverseChargeAmount",
      taxable: 12000,
      vat: 600,
      method: "generated",
      docId: doc,
      status: "draft",
      invoiceNumber: "IMP-2012-1",
    });
    const res = await t.as.post(`${base}/rows/bulk-status`, { to: "approved" });
    expect(res.status, res.text).toBe(422);
    expect(JSON.stringify(res.body)).toContain(doc);
    expect(JSON.stringify(res.body)).toContain("IMP-2012-1");
  });
});
