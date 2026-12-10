// @vitest-environment jsdom
/**
 * Inventory active-tab loading (T-1039): /inventory fetches only the active tab's queries instead
 * of firing all 9 endpoints on initial mount. Valuation still fetches /inventory/reorder while
 * collapsed so the header badge shows its count, and defers /inventory/ageing until opened.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  byTestId,
  click,
  COMPANY_ID,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => {
  const m = formHarnessQueryClientMock();
  m.queryClient.setDefaultOptions({
    queries: {
      retry: false,
      staleTime: Infinity,
      queryFn: async ({ queryKey }: { queryKey: readonly unknown[] }) => {
        const path = queryKey
          .filter((p) => p !== undefined && p !== null && typeof p !== "object")
          .map(String)
          .join("/")
          .replace(/\/+/g, "/");
        return m.apiRequest("GET", path);
      },
    },
  });
  return m;
});
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type InventoryComponent = typeof import("../../client/src/pages/Inventory").default;
let InventoryPage: InventoryComponent;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => undefined;
  const [mod] = await Promise.all([import("../../client/src/pages/Inventory"), loadLocale("en")]);
  InventoryPage = mod.default;
}, 180_000);

beforeEach(() => {
  resetHarness();
  window.localStorage.clear();
});

afterEach(async () => {
  await unmountPage();
});

const BASE = `/api/companies/${COMPANY_ID}`;

function seedFixtures() {
  setFixtures({
    [`${BASE}/products`]: [
      {
        id: "p1",
        name: "Bolt",
        nameAr: null,
        sku: "B-1",
        unitPrice: 10,
        costPrice: 5,
        currentStock: 5,
        lowStockThreshold: 10,
        unit: "pcs",
        isActive: true,
      },
    ],
    [`${BASE}/inventory-movements`]: [],
    [`${BASE}/accounts`]: [],
    [`${BASE}/inventory/valuation`]: {
      rows: [],
      totalValue: "0.00",
      glBalance: "0.00",
      difference: "0.00",
      reconciled: true,
    },
    [`${BASE}/inventory/ageing`]: { totals: [] },
    [`${BASE}/inventory/reorder`]: [
      {
        productId: "p1",
        name: "Bolt",
        nameAr: null,
        currentStock: 5,
        reorderPoint: 5,
        suggestedOrderQty: 20,
      },
    ],
    [`${BASE}/warehouses`]: [],
    [`${BASE}/stocktakes`]: [],
    [`${BASE}/inventory/settings`]: {
      costingMethod: "weighted_average",
      allowNegativeStock: false,
    },
  });
}

async function openVisibleTab(pattern: RegExp) {
  const tab = [...document.querySelectorAll('[role="tab"]')].find((t) =>
    pattern.test(t.textContent ?? "")
  ) as HTMLElement | undefined;
  expect(tab).toBeDefined();
  await act(async () => {
    tab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
  await flush(30);
}

describe("inventory active-tab loading", { timeout: 90_000 }, () => {
  it("loads products only on the initial products tab", async () => {
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    const urls = apiCalls("GET").map((c) => c.url);
    expect(urls).toContain(`${BASE}/products`);
    for (const suffix of [
      "/inventory/valuation",
      "/inventory/ageing",
      "/inventory/reorder",
      "/warehouses",
      "/stocktakes",
      "/inventory/settings",
      "/inventory-movements",
      "/accounts",
    ]) {
      expect(urls).not.toContain(`${BASE}${suffix}`);
    }
  });

  it("loads valuation and reorder on the valuation tab without fetching ageing", async () => {
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/valuation/i);

    const urls = apiCalls("GET").map((c) => c.url);
    expect(urls).toContain(`${BASE}/inventory/valuation`);
    expect(urls).toContain(`${BASE}/inventory/reorder`);
    expect(urls).not.toContain(`${BASE}/inventory/ageing`);
  });

  it("loads stocktakes when opening the stocktake tab", async () => {
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    let stocktakeItem = byTestId("tab-stocktake");
    if (!stocktakeItem) {
      const more = byTestId("scroll-tabs-more");
      expect(more).not.toBeNull();
      await act(async () => {
        more!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
        );
      });
      await flush(30);
      stocktakeItem = byTestId("tab-stocktake");
    }
    expect(stocktakeItem).not.toBeNull();
    await click(stocktakeItem);
    await flush(30);

    const urls = apiCalls("GET").map((c) => c.url);
    expect(urls).toContain(`${BASE}/stocktakes`);
  });

  it("shows the reorder count while the below-reorder section is collapsed", async () => {
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/valuation/i);

    expect(byTestId("toggle-reorder")?.getAttribute("aria-expanded")).toBe("false");
    expect(byTestId("reorder-count")?.textContent).toContain("1");
    expect(document.getElementById("inventory-reorder-panel")).toBeNull();
  });
});
