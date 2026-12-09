// @vitest-environment jsdom
/**
 * T-889 (audit purchases-expenses-07): the product dialog hides the stock-level fields for a
 * Service, keeps their values in the saved body, and folds the e-invoicing fields into a
 * disclosure that is collapsed unless the edited product already has a GTIN or RCM goods type.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  COMPANY_ID,
  apiCalls,
  buttonByText,
  byTestId,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickOption,
  renderPage,
  resetHarness,
  setFixtures,
  submit,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";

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
  window.localStorage.clear();
});
afterEach(async () => {
  await unmountPage();
});

const dialog = () => document.querySelector('[role="dialog"]') as HTMLElement;
const named = (name: string) => dialog().querySelector(`[name="${name}"]`);
const disclosure = () => byTestId("disclosure-product-einvoice");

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

const PRODUCT = {
  id: "p1",
  companyId: COMPANY_ID,
  name: "Consulting",
  nameAr: null,
  sku: "SVC-1",
  description: null,
  unitPrice: 100,
  costPrice: 0,
  vatRate: 0.05,
  unit: "hr",
  currentStock: 0,
  lowStockThreshold: 10,
  productType: "inventory",
  gtin: null,
  rcmGoodsType: null,
};

describe("[T-889] product dialog", { timeout: 120_000 }, () => {
  it("hides the stock-level fields for a Service and keeps the POST body keys and values", async () => {
    await renderPage(Inventory);
    await click(buttonByText(/add product/i));
    await type(named("name"), "Copier paper");
    await type(named("unitPrice"), "24.5");
    await type(named("reorderPoint"), "20");
    await type(named("lowStockThreshold"), "15");
    expect(named("reorderPoint")).not.toBeNull();

    const trigger = [...dialog().querySelectorAll('button[role="combobox"]')].find((b) =>
      /stock item/i.test(b.textContent ?? "")
    ) as HTMLElement;
    await pickOption(trigger, /^service/i);
    expect(named("reorderPoint")).toBeNull();
    expect(named("lowStockThreshold")).toBeNull();

    await submit(dialog().querySelector('button[type="submit"]'));
    const posts = apiCalls("POST").filter((c) => c.url === `${C}/products`);
    expect(posts).toHaveLength(1);
    const sent = JSON.parse(JSON.stringify(posts[0].body));
    expect(sent).toMatchObject({
      name: "Copier paper",
      unitPrice: 24.5,
      reorderPoint: 20,
      lowStockThreshold: 15,
      productType: "service",
    });
  });

  it("keeps the e-invoicing section collapsed on a new product", async () => {
    await renderPage(Inventory);
    await click(buttonByText(/add product/i));
    expect(disclosure()?.getAttribute("data-state")).toBe("closed");

    expect(byTestId("input-product-gtin")?.closest("[hidden]")).not.toBeNull();
    await click(disclosure()!.querySelector("button"));
    expect(disclosure()?.getAttribute("data-state")).toBe("open");
  });

  it("opens the e-invoicing section for a product with a GTIN, and a service edit hides the fields", async () => {
    setFixtures({
      [`${C}/products`]: [{ ...PRODUCT, productType: "service", gtin: "6291041500213" }],
    });
    await renderPage(Inventory);
    await flush(30);
    await openEdit();
    expect(disclosure()?.getAttribute("data-state")).toBe("open");
    expect((byTestId("input-product-gtin") as HTMLInputElement).value).toBe("6291041500213");
    expect(named("reorderPoint")).toBeNull();
    expect(named("lowStockThreshold")).toBeNull();
  });

  it("stays collapsed for an edited product with no GTIN and RCM type none", async () => {
    setFixtures({ [`${C}/products`]: [{ ...PRODUCT, rcmGoodsType: "none" }] });
    await renderPage(Inventory);
    await flush(30);
    await openEdit();
    expect(disclosure()?.getAttribute("data-state")).toBe("closed");
    expect(named("reorderPoint")).not.toBeNull();
  });
});
