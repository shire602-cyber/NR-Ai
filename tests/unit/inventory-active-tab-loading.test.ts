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
  buttonByText,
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

const mode = vi.hoisted(() => ({
  failSuffix: null as string | null,
  hangSuffix: null as string | null,
}));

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
        if (mode.hangSuffix && path.endsWith(mode.hangSuffix)) {
          return new Promise(() => {});
        }
        if (mode.failSuffix && path.endsWith(mode.failSuffix)) {
          const err = new m.ApiError("SQL error internal-boom");
          err.status = 500;
          throw err;
        }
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
  mode.failSuffix = null;
  mode.hangSuffix = null;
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

async function openOverflowTab(testId: string) {
  let item = byTestId(testId);
  if (!item) {
    const more = byTestId("scroll-tabs-more");
    expect(more).not.toBeNull();
    await act(async () => {
      more!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
    });
    await flush(30);
    item = byTestId(testId);
  }
  expect(item).not.toBeNull();
  await click(item);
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

  it("shows reorder loading skeleton with no (0) or empty copy while reorder hangs", async () => {
    mode.hangSuffix = "/inventory/reorder";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/valuation/i);

    expect(byTestId("reorder-loading")).not.toBeNull();
    expect(byTestId("reorder-loading")?.getAttribute("aria-busy")).toBe("true");
    expect(byTestId("reorder-count")).toBeNull();
    expect(document.body.textContent).not.toContain("(0)");
    expect(document.body.textContent).not.toMatch(/nothing/i);

    await click(byTestId("toggle-reorder"));
    await flush(30);
    expect(document.body.textContent).not.toMatch(/nothing/i);
    expect(byTestId("reorder-count")).toBeNull();
  });

  it("shows reorder error with Retry and no empty text when reorder fails", async () => {
    mode.failSuffix = "/inventory/reorder";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/valuation/i);

    const err = byTestId("reorder-error");
    expect(err).not.toBeNull();
    expect(err?.getAttribute("role")).toBe("alert");
    const retryBtn = err?.querySelector("button") ?? null;
    expect(retryBtn).not.toBeNull();
    expect(byTestId("reorder-count")).toBeNull();
    expect(document.body.textContent).not.toContain("(0)");
    expect(document.body.textContent).not.toMatch(/nothing/i);
    expect(document.body.textContent).not.toContain("internal-boom");

    mode.failSuffix = null;
    await click(retryBtn);
    await flush(30);

    expect(byTestId("reorder-error")).toBeNull();
    expect(byTestId("reorder-count")?.textContent).toBe("(1)");
    expect(apiCalls("GET").map((c) => c.url)).toContain(`${BASE}/inventory/reorder`);
  });

  it("shows warehouses error with Retry and keeps Add warehouse button visible", async () => {
    mode.failSuffix = "/warehouses";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openOverflowTab("tab-warehouses");

    const err = byTestId("warehouses-error");
    expect(err).not.toBeNull();
    expect(err?.getAttribute("role")).toBe("alert");
    const retryBtn = err?.querySelector("button") ?? null;
    expect(retryBtn).not.toBeNull();
    expect(buttonByText(/add warehouse/i)).not.toBeNull();
    expect(document.querySelector("table")).toBeNull();
    expect(document.body.textContent).not.toContain("internal-boom");

    mode.failSuffix = null;
    await click(retryBtn);
    await flush(30);

    expect(byTestId("warehouses-error")).toBeNull();
    expect(apiCalls("GET").map((c) => c.url)).toContain(`${BASE}/warehouses`);
  });

  it("shows warehouses loading skeleton and no empty table while warehouses hangs", async () => {
    mode.hangSuffix = "/warehouses";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openOverflowTab("tab-warehouses");

    expect(byTestId("warehouses-loading")).not.toBeNull();
    expect(byTestId("warehouses-loading")?.getAttribute("aria-busy")).toBe("true");
    expect(buttonByText(/add warehouse/i)).not.toBeNull();
    expect(document.querySelector("table")).toBeNull();
    expect(document.body.textContent).not.toMatch(/nothing/i);
  });

  it("shows loading skeletons for valuation, ageing, and stocktake", async () => {
    mode.hangSuffix = "/inventory/valuation";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/valuation/i);
    expect(byTestId("valuation-loading")).not.toBeNull();
    expect(byTestId("valuation-list-mobile")).toBeNull();

    mode.hangSuffix = "/inventory/ageing";
    await click(byTestId("toggle-stock-ageing"));
    await flush(30);
    expect(byTestId("ageing-loading")).not.toBeNull();

    mode.hangSuffix = "/stocktakes";
    await openOverflowTab("tab-stocktake");
    expect(byTestId("stocktake-loading")).not.toBeNull();
    expect(buttonByText(/new count/i)).not.toBeNull();
    expect(document.querySelector("table")).toBeNull();
  });

  it("shows error with Retry for valuation, ageing, and stocktake", async () => {
    mode.failSuffix = "/inventory/valuation";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/valuation/i);
    expect(byTestId("valuation-error")).not.toBeNull();
    expect(byTestId("valuation-error")?.querySelector("button")).not.toBeNull();

    mode.failSuffix = "/inventory/ageing";
    await click(byTestId("toggle-stock-ageing"));
    await flush(30);
    expect(byTestId("ageing-error")).not.toBeNull();
    expect(byTestId("ageing-error")?.querySelector("button")).not.toBeNull();

    mode.failSuffix = "/stocktakes";
    await openOverflowTab("tab-stocktake");
    expect(byTestId("stocktake-error")).not.toBeNull();
    expect(byTestId("stocktake-error")?.querySelector("button")).not.toBeNull();
    expect(buttonByText(/new count/i)).not.toBeNull();
  });
});
