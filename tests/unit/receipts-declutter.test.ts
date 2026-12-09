// @vitest-environment jsdom
/**
 * T-892: render test (behaviour), not a source-text test.
 * Verifies technical OCR/classifier details are absent from Receipts while the band badge stays,
 * and that the export area exposes one primary "Export to Excel" trigger.
 */
import { act, createElement, useEffect, type ComponentType } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { useReceiptQueue } from "../../client/src/components/receipts/ReceiptQueueProvider";
import type { ExtractedData, ProcessedReceipt } from "../../client/src/lib/receipt-draft-types";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole } from "../../shared/permissions";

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
const C = `/api/companies/${COMPANY_ID}`;
const R_RULE = "r0000000-0000-4000-8000-000000000892";
const R_AI = "r0000000-0000-4000-8000-000000000893";
const noop = () => {};

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as any).ResizeObserver ??= class {
    observe = noop;
    unobserve = noop;
    disconnect = noop;
  };
  (Element.prototype as any).scrollIntoView ??= noop;
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= noop;
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addListener: noop,
    removeListener: noop,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => false,
  })) as any;
});
beforeEach(() => resetHarness());
afterEach(async () => {
  await unmountPage();
  useI18n.getState().setLocale("en");
});

const ownText = (el: Element) =>
  Array.from(el.childNodes)
    .filter((n) => n.nodeType === Node.TEXT_NODE)
    .map((n) => n.textContent ?? "")
    .join("")
    .trim();

const makeOcr = (id: string, data: Partial<ExtractedData>): ProcessedReceipt => ({
  id,
  companyId: COMPANY_ID,
  file: new File(["x"], `${id}.jpg`, { type: "image/jpeg" }),
  preview: "data:image/png;base64,iVBORw0KGgo=",
  status: "completed",
  progress: 100,
  data: {
    merchant: "Emirates Mart",
    date: "2026-11-01",
    total: 105,
    currency: "AED",
    rawText: "x",
    ...data,
  },
});

async function renderReceipts() {
  const row = {
    companyId: COMPANY_ID,
    currency: "AED",
    date: "2026-11-01T00:00:00.000Z",
    posted: false,
    status: "pending",
  };
  setFixtures({
    [C]: COMPANY,
    "/api/ocr/status": { aiConfigured: true },
    [`${C}/receipts`]: [
      {
        ...row,
        id: R_RULE,
        merchant: "Cafe",
        amount: 52.5,
        category: "Meals",
        classifierMethod: "rule",
      },
      {
        ...row,
        id: R_AI,
        merchant: "Fuel",
        amount: 120,
        category: "Travel",
        classifierMethod: "openai",
      },
    ],
    [`${C}/accounts`]: [],
    [`${C}/bank-accounts`]: [],
    [`${C}/team/me`]: {
      role: "owner",
      permissions: permissionsForRole("owner"),
      grantableRoles: [],
      viaFirmAccess: false,
    },
  });
  const Page: ComponentType = (await import("../../client/src/pages/Receipts.tsx")).default;
  const seeded = [
    makeOcr("ocr-0", {
      confidence: 0.73,
      confidenceBand: "review",
      ocrSource: "tesseract",
      classifier: { method: "rule" },
    }),
    makeOcr("ocr-1", {
      confidence: 0.91,
      confidenceBand: "high",
      ocrSource: "ai",
      isTaxInvoice: true,
    }),
  ];
  function SeededReceipts() {
    const [, setQueue] = useReceiptQueue(COMPANY_ID);
    useEffect(() => {
      setQueue(seeded);
    }, [setQueue]);
    return createElement(Page);
  }
  await renderPage(SeededReceipts);
  await flushUntil(
    () =>
      !!document.querySelector('[data-testid="confidence-band-0"]') &&
      !!document.querySelector(`[data-testid="receipt-${R_RULE}"]`) &&
      !!document.querySelector('[data-testid="button-export-expenses"]'),
    10_000
  );
}

describe("T-892 Receipts page declutter", () => {
  it("hides technical OCR/classifier details while keeping the band badge", async () => {
    await renderReceipts();
    const text = document.body.textContent ?? "";
    for (const forbidden of ["Model confidence", "Local OCR", "AI vision", "73%"]) {
      expect(text).not.toContain(forbidden);
    }
    expect(document.querySelector('[data-testid="text-classifier-why-0"]')).toBeNull();
    expect(document.querySelector('[data-testid^="badge-classifier-internal-"]')).toBeNull();
    expect(document.querySelector('[data-testid^="badge-classifier-ai-"]')).toBeNull();
    expect(document.querySelector('[data-testid="badge-band-review-0"]')).not.toBeNull();
  }, 120_000);

  it("shows one primary Export to Excel trigger and distinct menu items", async () => {
    await renderReceipts();
    const exact = [...document.querySelectorAll("*")].filter(
      (el) => ownText(el) === "Export to Excel"
    );
    expect(exact).toHaveLength(1);
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="button-export-expenses"]'
    )!;
    await act(async () => {
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
      );
    });
    await flushUntil(
      () => !!document.querySelector('[data-testid="menu-export-expenses-excel"]'),
      5_000
    );
    const excel = document.querySelector<HTMLElement>('[data-testid="menu-export-expenses-excel"]');
    expect(excel).not.toBeNull();
    expect(excel!.textContent ?? "").not.toContain("Export to Excel");
    expect(document.querySelector('[data-testid="menu-export-expenses-excel-ocr"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="menu-export-expenses-sheets"]')).not.toBeNull();
  }, 120_000);
});
