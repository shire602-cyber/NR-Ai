/**
 * T-426: assistant facts carry the company's base currency as their unit, not a hardcoded AED.
 * Corporate tax stays AED-only (T-377): a non-AED company gets no CT amount, only a missing note.
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildAssistantFacts,
  renderFactsBlock,
  type AssistantFactDeps,
} from "../../server/services/ai/assistant-facts";
import { segmentAnswer } from "../../server/services/ai/assistant-answer";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-11-18T06:00:00Z");

const pl = {
  totalIncome: 5000,
  totalExpenses: 2000,
  netProfit: 3000,
  sections: {
    costOfSales: { total: 0, lines: [] },
    operatingExpenses: { total: 2000, lines: [] },
    otherExpenses: { total: 0, lines: [] },
  },
};

function deps(baseCurrency: string): AssistantFactDeps {
  return {
    grounding: vi.fn(async () => ({
      companyName: "Co",
      baseCurrency,
      period: { start: "2026-01-01", end: "2026-11-18" },
      figures: [
        {
          id: "F1",
          label: "Revenue (fiscal year to date)",
          value: 5000,
          unit: baseCurrency,
          source: "P&L",
        },
        { id: "F2", label: "Open invoices count", value: 2, unit: "count", source: "AR" },
      ],
      missing: [],
      insufficientData: false,
    })),
    profitAndLoss: vi.fn(async () => pl),
    agedReceivables: vi.fn(async () => ({
      documents: [],
      rows: [],
      totals: { current: 0, days30: 0, days60: 0, days90: 0, over90: 0, total: 0 },
    })),
    agedPayables: vi.fn(async () => ({ documents: [], rows: [], totals: { total: 0 } })),
    cashAccounts: vi.fn(async () => [{ accountName: "Bank", accountCode: "1020", balance: 100 }]),
    vatCompany: vi.fn(),
    computeVat201: vi.fn(),
    ctPreview: vi.fn(async () => ({
      liability: { accountingProfit: 3000, taxableIncome: 3000, taxPayable: 0 },
      sbrEligible: true,
    })),
    query: vi.fn(async () => ({ rows: [{ n: 0, total: 0 }] })),
  } as unknown as AssistantFactDeps;
}

describe("T-426 assistant fact units", () => {
  it("an AED company gets AED units on money facts", async () => {
    const f = await buildAssistantFacts(COMPANY, "What is my profit and cash this year?", {
      now: NOW,
      deps: deps("AED"),
    });
    const money = f.facts.filter((x) => x.unit !== "count");
    expect(money.length).toBeGreaterThan(0);
    expect(money.every((x) => x.unit === "AED")).toBe(true);
    expect(f.facts.find((x) => x.key === "openInvoicesCount")?.unit).toBe("count");
  });

  it("a USD company gets USD units on every base-currency fact", async () => {
    const f = await buildAssistantFacts(COMPANY, "What is my profit and cash this year?", {
      now: NOW,
      deps: deps("USD"),
    });
    const money = f.facts.filter((x) => x.unit !== "count");
    expect(money.length).toBeGreaterThan(1);
    expect(money.every((x) => x.unit === "USD")).toBe(true);
    const block = renderFactsBlock(f);
    expect(block).toContain("USD 5000.00");
    expect(block).not.toContain("AED");
    // The answer text shows the same unit for a cited figure.
    const id = f.facts.find((x) => x.key === "income")!.id;
    const { segments } = segmentAnswer(`Income was [${id}].`, f.facts);
    expect(segments.find((s) => s.type === "money")).toMatchObject({ currency: "USD" });
  });

  it("a USD company gets no corporate tax amount, only a missing note", async () => {
    const d = deps("USD");
    const f = await buildAssistantFacts(COMPANY, "How much corporate tax do I owe?", {
      now: NOW,
      deps: d,
    });
    expect(f.facts.filter((x) => x.key.startsWith("ct"))).toEqual([]);
    expect(f.facts.some((x) => x.unit === "AED")).toBe(false);
    expect(f.missing.map((m) => m.key)).toContain("ctNotAed");
    expect(d.ctPreview).not.toHaveBeenCalled();
  });

  it("an AED company still gets the corporate tax facts in AED", async () => {
    const f = await buildAssistantFacts(COMPANY, "How much corporate tax do I owe?", {
      now: NOW,
      deps: deps("AED"),
    });
    const ct = f.facts.filter((x) => x.key.startsWith("ct"));
    expect(ct.length).toBe(3);
    expect(ct.every((x) => x.unit === "AED")).toBe(true);
  });
});

describe("T-435: prose amounts in the company's base currency are recognised", () => {
  const usdFacts = [
    { id: "F1", value: 1200, unit: "USD" },
    { id: "F2", value: 5, unit: "count" as const },
  ];
  const moneyOf = (text: string, facts: Parameters<typeof segmentAnswer>[1]) =>
    segmentAnswer(text, facts).segments.filter((s) => s.type === "money");

  it("an uncited 'USD 1,200' is read as a USD amount (so the figures table can match it)", () => {
    expect(moneyOf("You earned USD 1,200 this month.", usdFacts)).toEqual([
      { type: "money", value: 1200, currency: "USD" },
    ]);
    expect(moneyOf("You earned 1,200.00 USD this month.", usdFacts)).toEqual([
      { type: "money", value: 1200, currency: "USD" },
    ]);
  });

  it("a cited figure still passes and yields one amount", () => {
    const { segments, cited } = segmentAnswer("Income was USD 1,200 [F1].", usdFacts);
    expect(cited).toEqual(["F1"]);
    expect(segments.filter((s) => s.type === "money")).toEqual([
      { type: "money", value: 1200, currency: "USD" },
    ]);
  });

  it("AED behaviour is unchanged, and other 3-letter words are not amounts", () => {
    expect(moneyOf("Profit is AED 55.5.", usdFacts)).toEqual([
      { type: "money", value: 55.5, currency: "AED" },
    ]);
    expect(moneyOf("VAT 201 is due; SAR 10 is not base.", usdFacts)).toEqual([]);
  });
});
