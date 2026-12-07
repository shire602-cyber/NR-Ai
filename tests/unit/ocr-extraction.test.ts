import { describe, it, expect } from "vitest";
import {
  normalizeOcrJson,
  VALID_OCR_CATEGORIES,
} from "../../server/services/ocr-extraction.service";
import {
  describeOcrProviders,
  formatProviderFailures,
  resolveOcrProviderKeys,
} from "../../server/services/ocr-provider-clients";

const TODAY = "2026-06-23";

describe("normalizeOcrJson — amount reconciliation", () => {
  it("derives subtotal + VAT from a total-only receipt (UAE 5%)", () => {
    const r = normalizeOcrJson(
      { merchant: "Acme", total: 105, vatPercentage: 5 },
      { today: TODAY }
    );
    expect(r.total).toBe(105);
    expect(r.amount).toBe(100); // 105 / 1.05
    expect(r.vatAmount).toBe(5);
  });

  it("computes total when only subtotal + VAT are present", () => {
    const r = normalizeOcrJson({ subtotal: 200, vatAmount: 10 }, { today: TODAY });
    expect(r.total).toBe(210);
    expect(r.amount).toBe(200);
    expect(r.vatAmount).toBe(10);
  });

  it("derives subtotal when total + VAT% present but no subtotal", () => {
    const r = normalizeOcrJson({ total: 210, vatPercentage: 5 }, { today: TODAY });
    expect(r.amount).toBe(200); // 210 / 1.05
  });

  it("treats explicit vatPercentage 0 as zero-rated", () => {
    const r = normalizeOcrJson({ total: 100, vatPercentage: 0 }, { today: TODAY });
    expect(r.vatAmount).toBe(0);
    expect(r.amount).toBe(100);
  });

  it("an explicit VAT 0 at a printed 5% rate with a 100 / 105 gap keeps VAT 0 and is held (AMOUNT_MISMATCH)", () => {
    const r = normalizeOcrJson(
      { merchant: "S", subtotal: 100, vatAmount: 0, vatPercentage: 5, total: 105 },
      { today: TODAY }
    );
    expect([r.amount, r.vatAmount, r.total]).toEqual([100, 0, 105]);
    expect(r.needsReview).toBe(true);
    expect(r.reviewIssues?.map((i) => i.code)).toEqual(["AMOUNT_MISMATCH"]);
    expect(r.reviewIssues?.[0].message).toMatch(
      /prints a VAT rate of 5% but a VAT amount of 0\.00/
    );
  });

  it("an explicit VAT 0 at a printed rate with no gap (100 / 100) is a clean zero-VAT receipt", () => {
    const r = normalizeOcrJson(
      { merchant: "S", subtotal: 100, vatAmount: 0, vatPercentage: 5, total: 100 },
      { today: TODAY }
    );
    expect([r.amount, r.vatAmount, r.total]).toEqual([100, 0, 100]);
    expect(r.reviewIssues).toEqual([]);
  });

  it("defaults missing vatPercentage to 5%", () => {
    const r = normalizeOcrJson({ subtotal: 100 }, { today: TODAY });
    expect(r.vatAmount).toBe(5);
    expect(r.total).toBe(105);
  });

  it("parses thousands separators", () => {
    const r = normalizeOcrJson({ total: "1,234.56", vatPercentage: 5 }, { today: TODAY });
    expect(r.total).toBe(1234.56);
  });

  it("ignores negative junk amounts (treated as 0)", () => {
    const r = normalizeOcrJson({ subtotal: -50, total: 105, vatPercentage: 5 }, { today: TODAY });
    expect(r.amount).toBe(100);
  });
});

describe("normalizeOcrJson — fields", () => {
  it("coerces an unknown category to Other", () => {
    const r = normalizeOcrJson({ category: "Spaceships", total: 105 }, { today: TODAY });
    expect(r.category).toBe("Other");
  });

  it("keeps a valid category", () => {
    const r = normalizeOcrJson({ category: "Utilities", total: 105 }, { today: TODAY });
    expect(r.category).toBe("Utilities");
    expect(VALID_OCR_CATEGORIES).toContain(r.category);
  });

  it("falls back to today for a missing/invalid date", () => {
    expect(normalizeOcrJson({ total: 1 }, { today: TODAY }).date).toBe(TODAY);
    expect(normalizeOcrJson({ date: "31-01-2026", total: 1 }, { today: TODAY }).date).toBe(TODAY);
  });

  it("accepts a valid ISO date", () => {
    expect(normalizeOcrJson({ date: "2026-01-31", total: 1 }, { today: TODAY }).date).toBe(
      "2026-01-31"
    );
  });

  it("defaults merchant and currency", () => {
    const r = normalizeOcrJson({ total: 1 }, { today: TODAY });
    expect(r.merchant).toBe("Unknown Merchant");
    expect(r.currency).toBe("AED");
  });

  it("passes through rawText and imageData", () => {
    const r = normalizeOcrJson(
      { total: 1 },
      { today: TODAY, rawText: "hello", imageData: "BASE64" }
    );
    expect(r.rawText).toBe("hello");
    expect(r.imageData).toBe("BASE64");
  });

  it("maps line items to {description}", () => {
    const r = normalizeOcrJson(
      { total: 1, lineItems: [{ description: "Widget", quantity: 2 }, { description: "Gadget" }] },
      { today: TODAY }
    );
    expect(r.lineItems).toEqual([{ description: "Widget" }, { description: "Gadget" }]);
  });
});

describe("OCR provider selection", () => {
  it("keeps OpenAI available when Anthropic is also configured", () => {
    const keys = resolveOcrProviderKeys({
      ANTHROPIC_API_KEY: "sk-ant-anthropic",
      OPENAI_API_KEY: "sk-openai",
    } as any);

    expect(keys).toEqual({
      anthropicKey: "sk-ant-anthropic",
      openaiKey: "sk-openai",
    });
  });

  it("treats an sk-ant OPENAI_API_KEY as Anthropic only", () => {
    const keys = resolveOcrProviderKeys({
      OPENAI_API_KEY: "sk-ant-misplaced",
    } as any);

    expect(keys).toEqual({
      anthropicKey: "sk-ant-misplaced",
      openaiKey: undefined,
    });
  });

  it("describes the fallback order and combines provider failures", () => {
    expect(describeOcrProviders({ anthropic: {} as any, openai: {} as any })).toBe(
      "Anthropic then OpenAI"
    );
    expect(
      formatProviderFailures([
        { provider: "Anthropic", error: new Error("quota exceeded") },
        { provider: "OpenAI", error: new Error("invalid key") },
      ])
    ).toBe("Anthropic: quota exceeded; OpenAI: invalid key");
  });
});

describe("normalizeOcrJson - calendar date validation (T-638)", () => {
  it("falls back to today for impossible dates", () => {
    for (const bad of ["2024-13-45", "2024-02-30", "2023-02-29", "2024-00-10", "2024-04-31"]) {
      const r = normalizeOcrJson({ total: 10, date: bad }, { today: TODAY });
      expect(r.date).toBe(TODAY);
      expect(Number.isNaN(new Date(r.date).getTime())).toBe(false);
    }
  });

  it("keeps a real date, including a leap day", () => {
    expect(normalizeOcrJson({ total: 10, date: "2024-02-29" }, { today: TODAY }).date).toBe(
      "2024-02-29"
    );
    expect(normalizeOcrJson({ total: 10, date: "2026-03-15" }, { today: TODAY }).date).toBe(
      "2026-03-15"
    );
  });
});
