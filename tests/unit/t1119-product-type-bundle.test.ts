// @vitest-environment jsdom
/**
 * T-1119: the product dialog stops offering "Bundle / kit" for new products and non-bundle edits,
 * keeps the option visible when editing an existing bundle, and explains that stock and cost are
 * not tracked for bundles.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  COMPANY_ID,
  buttonByText,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
let Inventory: typeof import("../../client/src/pages/Inventory").default;

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  Inventory = (await import("../../client/src/pages/Inventory")).default;
}, 180_000);

beforeEach(() => {
  resetHarness();
  useI18n.setState({ locale: "en" });
  window.localStorage.clear();
});

afterEach(async () => {
  useI18n.setState({ locale: "en" });
  await unmountPage();
});

const dialog = () => document.querySelector('[role="dialog"]') as HTMLElement;

async function openEdit() {
  const more = document.querySelector(
    'tbody button[aria-label="More actions"]'
  ) as HTMLElement | null;
  if (!more) throw new Error(document.body.innerHTML.slice(0, 3000));
  await act(async () => {
    more.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    );
  });
  await flush();
  const item = [...document.querySelectorAll('[role="menuitem"]')].find((i) =>
    /^edit/i.test(i.textContent ?? "")
  ) as HTMLElement | undefined;
  if (!item) throw new Error(document.body.innerHTML.slice(-3000));
  await click(item);
}

async function openProductTypeOptions(): Promise<string[]> {
  const label = [...dialog().querySelectorAll("label")].find((l) =>
    /product type/i.test(l.textContent ?? "")
  );
  const forId = label?.getAttribute("for");
  const trigger =
    (forId ? document.getElementById(forId) : null) ??
    ([...dialog().querySelectorAll('button[role="combobox"]')].find((b) =>
      /stock item|service \(no stock\)|bundle \/ kit/i.test(b.textContent ?? "")
    ) as HTMLElement | undefined);
  if (!trigger) throw new Error("product type select trigger not found");
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    );
  });
  await flush();
  return [...document.querySelectorAll('[role="option"]')].map((o) => (o.textContent ?? "").trim());
}

const PRODUCT = {
  id: "p1",
  companyId: COMPANY_ID,
  name: "Starter Pack",
  nameAr: null,
  sku: "PKG-1",
  description: null,
  unitPrice: 250,
  costPrice: 0,
  vatRate: 0.05,
  unit: "pcs",
  currentStock: 0,
  lowStockThreshold: 10,
  productType: "inventory",
  gtin: null,
  rcmGoodsType: null,
};

describe("[T-1119] product dialog bundle option", { timeout: 120_000 }, () => {
  it("does not offer Bundle / kit when creating a new product", async () => {
    await renderPage(Inventory);
    await click(buttonByText(/add product/i));

    const options = await openProductTypeOptions();
    expect(options).toContain("Stock item");
    expect(options).toContain("Service (no stock)");
    expect(options).not.toContain("Bundle / kit");
    expect(dialog().textContent).not.toContain("Stock and cost aren't tracked for bundles.");
  });

  it("shows the bundle option and tracking note when editing a bundle", async () => {
    setFixtures({ [`${C}/products`]: [{ ...PRODUCT, productType: "bundle" }] });
    await renderPage(Inventory);
    await flush(30);
    await openEdit();

    expect(dialog().textContent).toContain("Stock and cost aren't tracked for bundles.");

    const options = await openProductTypeOptions();
    expect(options).toContain("Stock item");
    expect(options).toContain("Service (no stock)");
    expect(options).toContain("Bundle / kit");

    await act(async () => {
      useI18n.setState({ locale: "ar" });
    });
    expect(dialog().textContent).toContain("لا يتم تتبع المخزون ولا التكلفة للحزم.");
  });

  it("does not offer Bundle / kit when editing an inventory product", async () => {
    setFixtures({ [`${C}/products`]: [{ ...PRODUCT, productType: "inventory" }] });
    await renderPage(Inventory);
    await flush(30);
    await openEdit();

    const options = await openProductTypeOptions();
    expect(options).toContain("Stock item");
    expect(options).toContain("Service (no stock)");
    expect(options).not.toContain("Bundle / kit");
    expect(dialog().textContent).not.toContain("Stock and cost aren't tracked for bundles.");
  });

  it("does not offer Bundle / kit when editing a service product", async () => {
    setFixtures({ [`${C}/products`]: [{ ...PRODUCT, productType: "service" }] });
    await renderPage(Inventory);
    await flush(30);
    await openEdit();

    const options = await openProductTypeOptions();
    expect(options).toContain("Stock item");
    expect(options).toContain("Service (no stock)");
    expect(options).not.toContain("Bundle / kit");
    expect(dialog().textContent).not.toContain("Stock and cost aren't tracked for bundles.");
  });
});
