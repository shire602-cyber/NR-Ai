/**
 * T-384: the server-rendered VAT summary blanks the boxes a NO_EXCHANGE_RATE issue makes
 * unreliable (null, not 0) and adds the translated note; a complete return renders numbers.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  issues: [] as Array<{ code: string; documentType?: string; severity?: string }>,
}));

vi.mock("../../server/db", () => ({ db: {}, pool: { query: vi.fn() } }));
vi.mock("../../server/tax/vat-engine", () => ({
  computeVat201: vi.fn(async () => ({
    complete: state.issues.length === 0,
    issues: state.issues,
    boxes: {
      box1aAbuDhabiAmount: 100,
      box1aAbuDhabiVat: 5,
      box1bDubaiAmount: 200,
      box1bDubaiVat: 10,
      box3ReverseChargeAmount: 0,
      box3ReverseChargeVat: 0,
      box4ZeroRatedAmount: 50,
      box5ExemptAmount: 0,
      box9ExpensesAmount: 80,
      box9ExpensesVat: 4,
      box10ReverseChargeAmount: 0,
      box10ReverseChargeVat: 0,
      box12TotalDueTax: 15,
      box13RecoverableTax: 4,
      box14PayableTax: 11,
    },
  })),
}));

import { renderVatSummary } from "../../server/services/report-render/statements";

const company = (locale: "en" | "ar") => ({
  id: "c1",
  name: "Acme",
  legalName: null,
  trn: null,
  address: null,
  locale,
  currency: "AED",
});
const period = { from: "2026-05-01", to: "2026-06-30" };
const NOTE_EN =
  "Some foreign-currency amounts have no exchange rate and were not converted to AED.";

async function rows(locale: "en" | "ar") {
  const r = await renderVatSummary(company(locale), period);
  const byItem = (prefix: string) =>
    r.tables[0].rows.find((row) => String(row.cells.item).includes(prefix))!.cells;
  return { r, byItem };
}

describe("T-384 VAT summary render without an exchange rate", () => {
  beforeEach(() => {
    state.issues = [];
  });

  it("control: all rates present renders numbers and no note", async () => {
    const { r, byItem } = await rows("en");
    expect(byItem("Box 1:")).toMatchObject({ amount: 300, vat: 15 });
    expect(byItem("Box 14").vat).toBe(11);
    expect(r.notes.some((n) => n.en === NOTE_EN)).toBe(false);
  });

  it("a foreign invoice without a rate blanks the output side and totals, keeps the input side", async () => {
    state.issues = [{ code: "NO_EXCHANGE_RATE", documentType: "invoice" }];
    const { r, byItem } = await rows("en");
    expect(byItem("Box 1:")).toMatchObject({ amount: null, vat: null });
    expect(byItem("Box 4")).toMatchObject({ amount: null });
    expect(byItem("Box 5")).toMatchObject({ amount: null });
    expect(byItem("Box 12").vat).toBeNull();
    expect(byItem("Box 14").vat).toBeNull();
    // Unaffected: purchases side.
    expect(byItem("Box 9")).toMatchObject({ amount: 80, vat: 4 });
    expect(byItem("Box 13").vat).toBe(4);
    expect(r.notes.map((n) => n.en)).toContain(NOTE_EN);
  });

  it("a bill without a rate blanks the input side, keeps Box 1", async () => {
    state.issues = [{ code: "NO_EXCHANGE_RATE", documentType: "bill" }];
    const { byItem } = await rows("en");
    expect(byItem("Box 9")).toMatchObject({ amount: null, vat: null });
    expect(byItem("Box 13").vat).toBeNull();
    expect(byItem("Box 14").vat).toBeNull();
    expect(byItem("Box 1:")).toMatchObject({ amount: 300, vat: 15 });
  });

  it("renders the Arabic note", async () => {
    state.issues = [{ code: "NO_EXCHANGE_RATE", documentType: "invoice" }];
    const { r, byItem } = await rows("ar");
    expect(byItem("المربع 14").vat).toBeNull();
    expect(r.notes.map((n) => n.ar)).toContain(
      "بعض المبالغ بالعملات الأجنبية ليس لها سعر صرف ولم يتم تحويلها إلى الدرهم الإماراتي."
    );
  });
});
