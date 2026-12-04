/**
 * T-364: server-rendered report headers and notes use the company's base currency, not a
 * hardcoded AED. VAT 201 boxes and the corporate-tax estimate stay AED (filed in AED by law).
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";
import { pdfToText } from "../unit/pdf-test-helpers";

const flat = (s: string) => s.replace(/\s+/g, " ");

const h = useHarness();
const PERIOD = "from=2026-05-01&to=2026-06-30";

async function seed(t: Tenant) {
  await postJournalEntry(t, {
    date: "2026-05-10",
    description: "Capital",
    lines: [
      { code: "1020", debit: 5000 },
      { code: "3010", credit: 5000 },
    ],
  });
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Overdue Customer",
    date: "2026-05-01",
    dueDate: "2026-05-15",
    lines: [{ description: "Work", quantity: 1, unitPrice: 2000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
}

async function rendered(t: Tenant, kind: string) {
  const r = await t.as.get(
    `/api/companies/${t.company.id}/reports/statements/${kind}?format=json&${PERIOD}&asOf=2026-06-30`
  );
  expect(r.status, r.text).toBe(200);
  return r.body as {
    tables: {
      columns: { header: { en: string; ar: string } }[];
      rows: { cells: Record<string, string | number | null> }[];
    }[];
    notes: { en: string; ar: string }[];
  };
}

const headersAndNotes = (r: Awaited<ReturnType<typeof rendered>>) =>
  JSON.stringify({ columns: r.tables.map((tb) => tb.columns), notes: r.notes });

describe("T-364 report render base currency", () => {
  it("a USD-base company gets USD headers; no AED or درهم outside the VAT/CT exceptions", async () => {
    const t = await h.createTenant({ name: "UsdRender", companyColumns: { base_currency: "USD" } });
    const rate = await t.as.post(`/api/companies/${t.company.id}/exchange-rates`, {
      fromCurrency: "USD",
      toCurrency: "AED",
      rate: 3.6725,
      effectiveDate: "2026-01-01",
    });
    expect(rate.status, rate.text).toBe(201);
    await seed(t);

    const tb = await rendered(t, "trial-balance");
    const bs = await rendered(t, "balance-sheet");
    expect(bs.tables[0].columns.at(-1)!.header).toEqual({ en: "Amount (USD)", ar: "المبلغ (USD)" });
    expect(headersAndNotes(tb)).not.toMatch(/AED|درهم/);

    const aging = await rendered(t, "ar-aging");
    expect(headersAndNotes(aging)).not.toMatch(/AED|درهم/);

    const exec = await rendered(t, "executive-summary");
    expect(exec.tables[0].columns[1].header).toEqual({ en: "USD", ar: "USD" });
    expect(exec.tables[1].columns.at(-1)!.header).toEqual({
      en: "Open (USD)",
      ar: "المتبقي (USD)",
    });
    // Box 14 is computed in AED: its row says so; the CT estimate is unavailable (null).
    const rows = exec.tables[0].rows.map((r) => r.cells);
    const box14 = rows.find((r) => String(r.item).includes("Box 14"))!;
    expect(box14.item).toBe("VAT payable this period (Box 14, AED)");
    // 2000 x 5% = 100 USD of output VAT at 3.6725.
    expect(box14.value).toBe(367.25);
    const ctRow = rows.find((r) => String(r.item).startsWith("Corporate tax estimate"))!;
    expect(ctRow.value).toBeNull();
    expect(exec.notes.map((n) => n.en)).toContain(
      "Corporate tax estimates need AED figures; this company's books are in USD."
    );
    expect(exec.notes.some((n) => n.en.includes("AED 375,000"))).toBe(false);

    // VAT 201 boxes stay AED.
    const vat = await rendered(t, "vat-summary");
    expect(vat.tables[0].columns.map((c) => c.header.en)).toEqual([
      "Item",
      "Amount (AED)",
      "VAT (AED)",
    ]);

    const { buildStatementFile } = await import("../../server/services/report-render/pack");
    const pdf = await buildStatementFile({
      companyId: t.company.id,
      kind: "balance-sheet",
      period: { from: "2026-05-01", to: "2026-06-30" },
      format: "pdf",
    });
    const text = flat(await pdfToText(pdf.content));
    expect(text).toContain("Amount (USD)");
    expect(text).not.toContain("AED");
  });

  it("a EUR company with no EUR->AED rate (USD has the peg fallback) withholds Box 14 and the CT estimate", async () => {
    const t = await h.createTenant({ name: "EurNoRate", companyColumns: { base_currency: "EUR" } });
    await seed(t);

    const exec = await rendered(t, "executive-summary");
    const rows = exec.tables[0].rows.map((r) => r.cells);
    expect(rows.find((r) => String(r.item).includes("Box 14"))!.value).toBeNull();
    expect(exec.notes.map((n) => n.en)).toContain("VAT position unavailable for this period.");

    const json = await t.as.get(
      `/api/companies/${t.company.id}/reports/executive-summary?${PERIOD}`
    );
    expect(json.status, json.text).toBe(200);
    expect(json.body.vatPayable).toBeNull();
    expect(json.body.corporateTaxEstimate).toBeNull();
  });

  it("an AED-base company keeps the AED headers", async () => {
    const t = await h.createTenant({ name: "AedRender" });
    await seed(t);

    const bs = await rendered(t, "balance-sheet");
    expect(bs.tables[0].columns.at(-1)!.header).toEqual({
      en: "Amount (AED)",
      ar: "المبلغ (درهم)",
    });
    const exec = await rendered(t, "executive-summary");
    expect(exec.tables[0].columns[1].header).toEqual({ en: "AED", ar: "درهم" });
    const aedRows = exec.tables[0].rows.map((r) => r.cells);
    expect(aedRows.some((r) => r.item === "VAT payable this period (Box 14)")).toBe(true);
    expect(
      aedRows.find((r) => String(r.item).startsWith("Corporate tax estimate"))!.value
    ).not.toBeNull();
    expect(exec.tables[1].columns.at(-1)!.header).toEqual({
      en: "Open (AED)",
      ar: "المتبقي (درهم)",
    });
  });
});
