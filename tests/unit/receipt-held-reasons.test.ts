import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  heldReasonTexts,
  ReceiptHeldReasons,
} from "../../client/src/pages/receipts/ReceiptHeldReasons";
import enLabels from "../../client/src/locales/en/pageLabels.json";
import arLabels from "../../client/src/locales/ar/pageLabels.json";
import enScreens from "../../client/src/locales/en/screens.json";
import arScreens from "../../client/src/locales/ar/screens.json";

const en = { ...enLabels, ...enScreens } as Record<string, string>;
const ar = { ...arLabels, ...arScreens } as Record<string, string>;
const issues = [
  { code: "VAT_DERIVED", severity: "warning" as const, message: "VAT was calculated." },
  { code: "NON_VAT_FEE", severity: "warning" as const, message: "Fee carries no VAT." },
];

describe("ReceiptHeldReasons", () => {
  it("shows the saved reasons in English", () => {
    const html = renderToStaticMarkup(
      createElement(ReceiptHeldReasons, { receiptId: "r1", issues, locale: "en", t: en })
    );
    expect(html).toContain('data-testid="receipt-held-reasons-r1"');
    expect(html).toContain(en["screens.receiptHeldReasonsTitle"]);
    expect(html).toContain(en["pageLabels.receiptIssueVatDerived"]);
    expect(html).toContain("Fee carries no VAT.");
  });

  it("shows the saved reasons in Arabic with no English fallback text", () => {
    const html = renderToStaticMarkup(
      createElement(ReceiptHeldReasons, { receiptId: "r1", issues, locale: "ar", t: ar })
    );
    expect(html).toContain(ar["screens.receiptHeldReasonsTitle"]);
    expect(html).toContain(ar["pageLabels.receiptIssueVatDerived"]);
    expect(html).toContain(ar["pageLabels.receiptIssueGeneral"]);
    expect(html).not.toContain("Fee carries no VAT.");
  });

  it("renders nothing without saved issues", () => {
    expect(heldReasonTexts(null, "en", en)).toEqual([]);
    expect(
      renderToStaticMarkup(
        createElement(ReceiptHeldReasons, { receiptId: "r1", issues: null, locale: "en", t: en })
      )
    ).toBe("");
  });
});
