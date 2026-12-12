// @vitest-environment jsdom
/**
 * T-899: OCR review and Edit receipt dialogs share one ReceiptCategorySelect offering the 13
 * active categories (excluding legacy Meals & Entertainment unless already saved), preserving
 * unknown saved values and submit payloads.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, useEffect, type ComponentType } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  apiCalls,
  byTestId,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickOption,
  renderPage,
  resetHarness,
  setFixtures,
  submit,
  unmountPage,
} from "./helpers/form-harness";
import { useReceiptQueue } from "../../client/src/components/receipts/ReceiptQueueProvider";
import { RECEIPT_CATEGORY_OPTIONS, receiptCategoryLabel } from "@/lib/receiptSearch";
import type { ExtractedData, ProcessedReceipt } from "../../client/src/lib/receipt-draft-types";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole } from "../../shared/permissions";
import enForms from "../../client/src/locales/en/forms.json";
import enPageLabels from "../../client/src/locales/en/pageLabels.json";
import enPages from "../../client/src/locales/en/pages.json";
import enScreens from "../../client/src/locales/en/screens.json";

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
const R_MEALS_ENT = "r0000000-0000-4000-8000-000000000891";
const R_RENT = "r0000000-0000-4000-8000-000000000892";
const R_EMPTY = "r0000000-0000-4000-8000-000000000893";
const R_UNKNOWN = "r0000000-0000-4000-8000-000000000894";
const R_EDIT = "r0000000-0000-4000-8000-000000000895";
const noop = () => {};

const LOCALES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../client/src/locales");

function loadMergedCatalog(locale: "en" | "ar"): Record<string, string> {
  const dir = join(LOCALES_DIR, locale);
  const merged: Record<string, string> = {};
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  files.sort();
  for (const file of files) {
    Object.assign(merged, JSON.parse(readFileSync(join(dir, file), "utf8")));
  }
  return merged;
}

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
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

const makeSaved = (overrides: Record<string, unknown> & { id: string }) => ({
  companyId: COMPANY_ID,
  merchant: "Atlas Stationery",
  date: "2026-11-01",
  amount: 210,
  vatAmount: 10,
  currency: "AED",
  category: "Office Supplies",
  posted: true,
  status: "posted",
  ...overrides,
});

async function renderReceipts({
  ocr = [],
  saved = [],
}: {
  ocr?: ProcessedReceipt[];
  saved?: Array<Record<string, unknown> & { id: string }>;
}) {
  setFixtures({
    [C]: COMPANY,
    "/api/ocr/status": { aiConfigured: true },
    [`${C}/receipts`]: saved,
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
  function SeededReceipts() {
    const [, setQueue] = useReceiptQueue(COMPANY_ID);
    useEffect(() => {
      if (ocr.length > 0) setQueue(ocr);
    }, [setQueue]);
    return createElement(Page);
  }
  await renderPage(SeededReceipts);
  await flushUntil(
    () =>
      (ocr.length === 0 || !!byTestId("select-category-0")) &&
      (saved.length === 0 || !!byTestId(`button-edit-receipt-${saved[0].id}`)),
    10_000
  );
}

async function openAndReadOptions(trigger: Element | null) {
  if (!trigger) throw new Error("select trigger not found");
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    );
  });
  await flush();
  const options = [...document.querySelectorAll('[role="option"]')].map((el) => ({
    value: el.getAttribute("data-value"),
    label: (el.textContent ?? "").trim(),
  }));
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    );
  });
  await flush();
  return options;
}

async function openEditFor(id: string) {
  await click(byTestId(`button-edit-receipt-${id}`));
  await flushUntil(() => !!byTestId("select-edit-category"), 5_000);
}

async function closeEditDialog() {
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    );
  });
  await flushUntil(() => !byTestId("dialog-edit-receipt"), 5_000);
}

describe("T-899 shared receipts category Select", () => {
  it("offers the same 13 options in OCR and Edit without Meals & Entertainment", async () => {
    await renderReceipts({
      ocr: [makeOcr("ocr-0", { category: "Office Supplies" })],
      saved: [makeSaved({ id: R_RENT, category: "Rent" })],
    });

    const ocrOptions = await openAndReadOptions(byTestId("select-category-0"));
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0);

    await openEditFor(R_RENT);
    const editOptions = await openAndReadOptions(byTestId("select-edit-category"));

    expect(RECEIPT_CATEGORY_OPTIONS).toHaveLength(13);
    expect(ocrOptions).toHaveLength(13);
    expect(editOptions).toHaveLength(13);
    expect(ocrOptions).toEqual(editOptions);
    expect(ocrOptions.map((o) => o.value)).toEqual(RECEIPT_CATEGORY_OPTIONS.map((o) => o.value));
    expect(ocrOptions.map((o) => o.value)).toEqual([
      "Office Supplies",
      "Meals",
      "Travel",
      "Utilities",
      "Marketing",
      "Equipment",
      "Communication",
      "Professional Services",
      "Insurance",
      "Maintenance",
      "Rent",
      "Other",
      "Software",
    ]);
    expect(ocrOptions.map((o) => o.value)).not.toContain("Meals & Entertainment");
    expect(ocrOptions.find((o) => o.value === "Meals")?.label).toBe(
      enForms["forms.claim.cat.Meals"]
    );
  }, 120_000);

  it("shows labels for saved Meals & Entertainment and Rent, and placeholders", async () => {
    await renderReceipts({
      ocr: [
        makeOcr("ocr-0", { category: "Meals & Entertainment" }),
        makeOcr("ocr-1", { category: "Rent" }),
        makeOcr("ocr-2", { category: undefined }),
      ],
      saved: [
        makeSaved({ id: R_MEALS_ENT, category: "Meals & Entertainment" }),
        makeSaved({ id: R_RENT, category: "Rent" }),
        makeSaved({ id: R_EMPTY, category: null }),
      ],
    });

    const mealsEntLabel = enPageLabels["pageLabels.mealsEntertainment"];
    const rentLabel = enPages["pages.receiptsCategoryRent"];

    expect(byTestId("select-category-0")!.textContent?.trim()).toBe(mealsEntLabel);
    expect(byTestId("select-category-1")!.textContent?.trim()).toBe(rentLabel);
    expect(byTestId("select-category-2")!.textContent?.trim()).toBe(
      enForms["forms.claim.category"]
    );

    await openEditFor(R_MEALS_ENT);
    const editTrigger = byTestId("select-edit-category")!;
    expect(editTrigger.textContent?.trim()).toBe(mealsEntLabel);
    expect(editTrigger.id).toBeTruthy();
    const linkedLabel = [...document.querySelectorAll<HTMLLabelElement>("label[for]")].find(
      (label) => label.htmlFor === editTrigger.id
    );
    expect(linkedLabel).toBeDefined();
    await closeEditDialog();

    await openEditFor(R_RENT);
    expect(byTestId("select-edit-category")!.textContent?.trim()).toBe(rentLabel);
    await closeEditDialog();

    await openEditFor(R_EMPTY);
    expect(byTestId("select-edit-category")!.textContent?.trim()).toBe(
      enScreens["screens.selectCategory"]
    );
  }, 120_000);

  it("shows an unknown saved category like Transport as-is in the Edit select", async () => {
    await renderReceipts({
      saved: [makeSaved({ id: R_UNKNOWN, category: "Transport" })],
    });

    await openEditFor(R_UNKNOWN);
    const trigger = byTestId("select-edit-category")!;
    expect(trigger.textContent?.trim()).toBe("Transport");

    const options = await openAndReadOptions(trigger);
    expect(options).toHaveLength(14);
    expect(options[0]).toEqual({ value: "Transport", label: "Transport" });
  }, 120_000);

  it("submits an untouched unknown saved category like Transport unchanged on Edit", async () => {
    await renderReceipts({
      saved: [makeSaved({ id: R_UNKNOWN, category: "Transport" })],
    });

    await openEditFor(R_UNKNOWN);
    await submit(byTestId("button-submit-edit-receipt"));
    await flushUntil(() => apiCalls("PUT").length === 1, 5_000);

    const puts = apiCalls("PUT").filter((c) => c.url === `/api/receipts/${R_UNKNOWN}`);
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toEqual({
      merchant: "Atlas Stationery",
      date: "2026-11-01",
      amount: 210,
      vatAmount: 10,
      category: "Transport",
      currency: "AED",
    });
  }, 120_000);

  it("renders Arabic labels for Meals and legacy saved Meals & Entertainment", async () => {
    await act(async () => {
      useI18n.getState().setLocale("ar");
    });

    await renderReceipts({
      saved: [makeSaved({ id: R_MEALS_ENT, category: "Meals & Entertainment" })],
    });

    await openEditFor(R_MEALS_ENT);
    const trigger = byTestId("select-edit-category")!;
    expect(trigger.textContent?.trim()).toBe("وجبات وضيافة");

    const options = await openAndReadOptions(trigger);
    expect(options).toHaveLength(14);
    expect(options[0]).toEqual({ value: "Meals & Entertainment", label: "وجبات وضيافة" });
    expect(options.find((o) => o.value === "Meals")).toEqual({ value: "Meals", label: "وجبات" });
  }, 120_000);

  it("gives all 13 offered options pairwise distinct labels in both EN and AR catalogs", () => {
    for (const locale of ["en", "ar"] as const) {
      const catalog = loadMergedCatalog(locale);
      const labels = RECEIPT_CATEGORY_OPTIONS.map((opt) => catalog[opt.labelKey]);

      expect(labels).toHaveLength(13);
      for (const label of labels) {
        expect(label).toBeTruthy();
      }
      expect(new Set(labels).size).toBe(13);
      expect(
        RECEIPT_CATEGORY_OPTIONS.map((opt) => receiptCategoryLabel(catalog, opt.value))
      ).toEqual(labels);
      expect(receiptCategoryLabel(catalog, "Meals")).not.toBe(
        receiptCategoryLabel(catalog, "Meals & Entertainment")
      );
    }
  });

  it("sends the picked category value unchanged in the Edit submit payload", async () => {
    await renderReceipts({
      saved: [makeSaved({ id: R_EDIT, category: "Office Supplies" })],
    });

    await openEditFor(R_EDIT);
    await pickOption(byTestId("select-edit-category"), enPages["pages.professionalServices"]);
    await submit(byTestId("button-submit-edit-receipt"));
    await flushUntil(() => apiCalls("PUT").length === 1, 5_000);

    const puts = apiCalls("PUT").filter((c) => c.url === `/api/receipts/${R_EDIT}`);
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toEqual({
      merchant: "Atlas Stationery",
      date: "2026-11-01",
      amount: 210,
      vatAmount: 10,
      category: "Professional Services",
      currency: "AED",
    });
  }, 120_000);
});
