// @vitest-environment jsdom
/**
 * T-520: the quote editor shows the same totals the server stores (computeSalesDocument, per-line
 * VAT rounded in fils) and labels every figure in the document's currency, not a hard-coded AED.
 */
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import {
  COMPANY_ID,
  byTestId,
  editorPage,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { computeSalesDocument } from "../../server/services/document-totals.service";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = "d0000000-0000-4000-8000-000000000002";

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});
beforeEach(() => {
  resetHarness();
});
afterEach(async () => {
  await unmountPage();
  useI18n.setState({ locale: "en" });
});

async function openEditor(locale: "en" | "ar") {
  useI18n.setState({ locale });
  setFixtures({
    [`/api/quotes/${ID}`]: {
      id: ID,
      companyId: COMPANY_ID,
      number: "QT-1",
      customerName: "Customer",
      date: "2026-03-01",
      expiryDate: "2026-03-31",
      currency: "USD",
      lines: [
        { description: "A", quantity: 3, unitPrice: 1.15, vatSupplyType: "standard_rated" },
        { description: "B", quantity: 1, unitPrice: 0.1, vatSupplyType: "zero_rated" },
      ],
    },
  });
  const Page = (await import("../../client/src/pages/Quotes")).default;
  const mem = memoryLocation({ path: `/quotes/${ID}/edit`, record: true });
  await renderPage(() => createElement(Router, { hook: mem.hook }, createElement(Page)));
  await flush(10);
}

/** Every Money figure in the editor: its currency attribute and rendered amount. */
function moneyFigures() {
  return [...editorPage().querySelectorAll<HTMLElement>("[data-money-currency]")].map((el) => ({
    currency: el.getAttribute("data-money-currency"),
    amount: el.querySelector(".money-amount")?.textContent ?? "",
  }));
}

describe("[T-520] quote editor totals", () => {
  const server = computeSalesDocument(
    [
      { quantity: 3, unitPriceFils: 115, vatRate: 0.05, vatSupplyType: "standard_rated" },
      { quantity: 1, unitPriceFils: 10, vatRate: 0, vatSupplyType: "zero_rated" },
    ],
    { resolve: true }
  );
  const fmt = (fils: number) => (fils / 100).toFixed(2);

  it("the server rounds VAT to 0.17 and totals 3.72", () => {
    expect(fmt(server.vatFils)).toBe("0.17");
    expect(fmt(server.totalFils)).toBe("3.72");
  });

  for (const locale of ["en", "ar"] as const) {
    it(`${locale}: shows the server's VAT and total in USD, never AED`, async () => {
      await openEditor(locale);
      expect(byTestId("dialog-quote-form")).toBeTruthy();
      const figures = moneyFigures();
      expect(figures.length).toBeGreaterThan(0);
      expect(figures.every((f) => f.currency === "USD")).toBe(true);
      const amounts = figures.map((f) => f.amount);
      expect(amounts).toContain(fmt(server.subtotalFils));
      expect(amounts).toContain(fmt(server.vatFils));
      expect(amounts).toContain(fmt(server.totalFils));
      // Per-line amount of the standard-rated line: 3.45 + 0.17.
      expect(amounts).toContain("3.62");
      expect(byTestId("editor-total")?.textContent).toContain("3.72");
      // The currency select legitimately lists AED; no Money figure may use it.
      expect(figures.some((f) => f.currency === "AED")).toBe(false);
    });
  }

  it("a blank quantity counts as 0 and does not crash", async () => {
    await openEditor("en");
    await type(editorPage().querySelector('[name="lines.0.quantity"]'), "");
    await flush(5);
    const figures = moneyFigures();
    expect(figures.every((f) => f.currency === "USD")).toBe(true);
    expect(byTestId("editor-total")?.textContent).toContain("0.10");
    expect(figures.map((f) => f.amount)).toContain("0.00");
  });
});
