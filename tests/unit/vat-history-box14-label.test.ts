// @vitest-environment jsdom
/**
 * Mobile VAT history card box 14 labels: refund, tax payable and zero neutral states
 * rendered through the real VATFiling page in English and Arabic.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveCompanyProvider } from "../../client/src/components/ActiveCompanyProvider";
import { setAuthHint } from "../../client/src/lib/authHint";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { COMPANY, COMPANY_ID } from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIST_PATH = "/api/companies";
const PROFILE_PATH = `/api/companies/${COMPANY_ID}`;
const RETURNS_PATH = `${PROFILE_PATH}/vat-returns`;

const REFUND_ID = "r0000000-0000-4000-8000-000000001077";
const PAYABLE_ID = "r0000000-0000-4000-8000-000000001078";
const ZERO_ID = "r0000000-0000-4000-8000-000000001079";

const baseReturn = {
  companyId: COMPANY_ID,
  status: "ready",
  paymentStatus: "unpaid",
  paymentAmount: null,
  paymentDate: null,
  ftaReferenceNumber: null,
  notes: null,
  createdAt: "2026-10-02T00:00:00.000Z",
};

const vatReturnsFixture = [
  {
    ...baseReturn,
    id: REFUND_ID,
    periodStart: "2026-01-01T00:00:00.000Z",
    periodEnd: "2026-03-31T23:59:59.999Z",
    dueDate: "2026-04-28T00:00:00.000Z",
    box8TotalVat: 500,
    box11TotalVat: 850.25,
    box12TotalDueTax: 500,
    box13RecoverableTax: 850.25,
    box14PayableTax: -350.25,
  },
  {
    ...baseReturn,
    id: PAYABLE_ID,
    periodStart: "2026-04-01T00:00:00.000Z",
    periodEnd: "2026-06-30T23:59:59.999Z",
    dueDate: "2026-07-28T00:00:00.000Z",
    box8TotalVat: 2000,
    box11TotalVat: 765.5,
    box12TotalDueTax: 2000,
    box13RecoverableTax: 765.5,
    box14PayableTax: 1234.5,
  },
  {
    ...baseReturn,
    id: ZERO_ID,
    periodStart: "2026-07-01T00:00:00.000Z",
    periodEnd: "2026-09-30T23:59:59.999Z",
    dueDate: "2026-10-28T00:00:00.000Z",
    box8TotalVat: 100,
    box11TotalVat: 100,
    box12TotalDueTax: 100,
    box13RecoverableTax: 100,
    box14PayableTax: 0,
  },
];

type Answer = { status: number; body: unknown };
let answers: Record<string, Answer>;
let container: HTMLDivElement;
let root: Root;
const originalDefaults = queryClient.getDefaultOptions();

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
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
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  await import("../../client/src/pages/VATFiling");
  queryClient.setDefaultOptions({
    ...originalDefaults,
    queries: { ...originalDefaults.queries, retry: false },
  });
}, 120_000);

afterAll(() => queryClient.setDefaultOptions(originalDefaults));

beforeEach(() => {
  queryClient.clear();
  onlineManager.setOnline(true);
  useI18n.getState().setLocale("en");
  setAuthHint();
  queryClient.setQueryData([LIST_PATH], [{ ...COMPANY }]);
  answers = {
    [LIST_PATH]: { status: 200, body: [{ ...COMPANY }] },
    [PROFILE_PATH]: { status: 200, body: { ...COMPANY } },
    [RETURNS_PATH]: { status: 200, body: vatReturnsFixture },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const answer = answers[new URL(String(input), "http://localhost").pathname] ?? {
        status: 404,
        body: { message: "not found" },
      };
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { "content-type": "application/json" },
      });
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  onlineManager.setOnline(true);
  useI18n.getState().setLocale("en");
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

async function mount() {
  const { default: VATFiling } = await import("../../client/src/pages/VATFiling");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ActiveCompanyProvider, null, createElement(VATFiling))
      )
    );
  });
  for (
    let i = 0;
    i < 100 && !container.querySelector('[data-testid="mobile-vat-return-list"]');
    i++
  ) {
    await act(async () => new Promise((r) => setTimeout(r, 50)));
  }
  await settle();
}

function mobileBox14Cell(returnId: string): {
  label: string;
  amountText: string;
  className: string;
} {
  const list = container.querySelector('[data-testid="mobile-vat-return-list"]');
  expect(list).toBeTruthy();
  const viewBtn = list!.querySelector(`[data-testid="mobile-button-view-vat-${returnId}"]`);
  expect(viewBtn).toBeTruthy();
  let card = viewBtn as HTMLElement | null;
  while (card && card.parentElement !== list) card = card.parentElement;
  expect(card).toBeTruthy();
  const cell = card!.querySelector(".grid-cols-3 > div:last-child");
  expect(cell).toBeTruthy();
  const paragraphs = cell!.querySelectorAll("p");
  expect(paragraphs).toHaveLength(2);
  return {
    label: paragraphs[0].textContent?.trim() ?? "",
    amountText: paragraphs[1].textContent?.trim() ?? "",
    className: paragraphs[1].className,
  };
}

describe("VAT history mobile card box 14 label", () => {
  it("shows refund, payable and neutral zero labels with existing tones and absolute amounts in English", async () => {
    await mount();

    const refund = mobileBox14Cell(REFUND_ID);
    expect(refund.label).toBe("VAT refund due");
    expect(refund.className).toContain("text-success");
    expect(refund.amountText).toContain("350.25");
    expect(refund.amountText).not.toMatch(/[-−]/);

    const payable = mobileBox14Cell(PAYABLE_ID);
    expect(payable.label).toBe("Net VAT payable");
    expect(payable.className).toContain("text-destructive");
    expect(payable.amountText).toContain("1,234.50");

    const zero = mobileBox14Cell(ZERO_ID);
    expect(zero.label).toBe("Net");
    expect(zero.className).toContain("text-foreground");
    expect(zero.amountText).toContain("0.00");
  });

  it("shows refund, payable and neutral zero labels in Arabic", async () => {
    await act(async () => {
      useI18n.getState().setLocale("ar");
    });
    await mount();

    const refund = mobileBox14Cell(REFUND_ID);
    expect(refund.label).toBe("استرداد ضريبي مستحق");
    expect(refund.className).toContain("text-success");
    expect(refund.amountText).toContain("350.25");

    const payable = mobileBox14Cell(PAYABLE_ID);
    expect(payable.label).toBe("صافي ضريبة القيمة المضافة المستحقة");
    expect(payable.className).toContain("text-destructive");
    expect(payable.amountText).toContain("1,234.50");

    const zero = mobileBox14Cell(ZERO_ID);
    expect(zero.label).toBe("الصافي");
    expect(zero.className).toContain("text-foreground");
    expect(zero.amountText).toContain("0.00");
  });
});
