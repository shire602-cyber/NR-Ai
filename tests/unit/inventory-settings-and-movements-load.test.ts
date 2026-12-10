// @vitest-environment jsdom
/**
 * Inventory costing dialog and lazy tabs load-state behaviour (T-1039 follow-up):
 * - Costing settings never render fallback defaults while offline or after a failed GET.
 * - Switching companies never leaks the previous company's costing method or PUT target.
 * - Movements tab uses ListQueryTable so failed/offline loads never render empty-state copy.
 * - Transfer warehouse selects stay disabled until warehouses load.
 */
import { act } from "react";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  buttonByText,
  byTestId,
  click,
  COMPANY,
  COMPANY_ID,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickOption,
  renderPage,
  rerenderPage,
  resetHarness,
  setFixtures,
  setWorkspaceCompany,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";

const mode = vi.hoisted(() => ({
  failSuffix: null as string | null,
  hangSuffix: null as string | null,
  deferPath: null as string | null,
  resolveDeferred: null as (() => void) | null,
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
        if (mode.deferPath && path === mode.deferPath) {
          await new Promise<void>((resolve) => {
            mode.resolveDeferred = resolve;
          });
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
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  const [mod] = await Promise.all([import("../../client/src/pages/Inventory"), loadLocale("en")]);
  InventoryPage = mod.default;
}, 180_000);

beforeEach(() => {
  resetHarness();
  onlineManager.setOnline(true);
  mode.failSuffix = null;
  mode.hangSuffix = null;
  mode.deferPath = null;
  mode.resolveDeferred = null;
  window.localStorage.clear();
});

afterEach(async () => {
  onlineManager.setOnline(true);
  await unmountPage();
});

const BASE = `/api/companies/${COMPANY_ID}`;
const COMPANY_B = {
  ...COMPANY,
  id: "c0000000-0000-4000-8000-000000000002",
  name: "Second Trading LLC",
};
const BASE_B = `/api/companies/${COMPANY_B.id}`;

const PRODUCT_BOLT = {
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
};

function seedFixtures(overrides: Record<string, unknown> = {}) {
  setFixtures({
    [`${BASE}/products`]: [PRODUCT_BOLT],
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
    [`${BASE}/inventory/reorder`]: [],
    [`${BASE}/warehouses`]: [],
    [`${BASE}/stocktakes`]: [],
    [`${BASE}/inventory/settings`]: {
      costingMethod: "weighted_average",
      allowNegativeStock: false,
    },
    ...overrides,
  });
}

const costingSelectTrigger = () =>
  document.querySelector('[aria-label="Costing method"]') as HTMLElement | null;

async function openCostingDialog() {
  const overflow = byTestId("page-header-overflow");
  expect(overflow).not.toBeNull();
  await act(async () => {
    overflow!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    );
  });
  await vi.waitFor(
    () => {
      expect(byTestId("menu-costing-method")).not.toBeNull();
    },
    { timeout: 5_000 }
  );
  await click(byTestId("menu-costing-method"));
  await flush(30);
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
    await vi.waitFor(
      () => {
        expect(byTestId(testId)).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    item = byTestId(testId);
  }
  expect(item).not.toBeNull();
  await click(item);
  await flush(30);
}

describe("inventory costing settings and movements load states", { timeout: 90_000 }, () => {
  it("shows an error and hides costing controls when settings fail to load", async () => {
    mode.failSuffix = "/inventory/settings";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openCostingDialog();

    await vi.waitFor(
      () => {
        expect(byTestId("costing-settings-error")).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    expect(byTestId("costing-settings-error")?.getAttribute("role")).toBe("alert");
    expect(costingSelectTrigger()).toBeNull();
    expect(document.querySelector('[role="switch"]')).toBeNull();
    expect(apiCalls("PUT")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("internal-boom");
  });

  it("shows an offline state and hides costing controls when offline", async () => {
    onlineManager.setOnline(false);
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openCostingDialog();

    await vi.waitFor(
      () => {
        expect(byTestId("costing-settings-offline")).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    expect(byTestId("costing-settings-offline")?.getAttribute("role")).toBe("alert");
    expect(costingSelectTrigger()).toBeNull();
    expect(document.querySelector('[role="switch"]')).toBeNull();
    expect(apiCalls("PUT")).toHaveLength(0);
  });

  it("loads the server costing settings after clicking Retry following a failure", async () => {
    mode.failSuffix = "/inventory/settings";
    seedFixtures({
      [`${BASE}/inventory/settings`]: {
        costingMethod: "fifo",
        allowNegativeStock: true,
      },
    });
    await renderPage(InventoryPage);
    await flush(30);

    await openCostingDialog();

    await vi.waitFor(
      () => {
        expect(byTestId("costing-settings-error")).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    expect(costingSelectTrigger()).toBeNull();

    mode.failSuffix = null;
    const retryBtn = buttonByText(/try again/i, byTestId("costing-settings-error")!);
    expect(retryBtn).not.toBeNull();
    await click(retryBtn);

    await vi.waitFor(
      () => {
        expect(byTestId("costing-settings-error")).toBeNull();
        expect(costingSelectTrigger()?.textContent).toMatch(/FIFO \(first in, first out\)/i);
      },
      { timeout: 5_000 }
    );
    expect(document.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  });

  it("shows the fixture costingMethod and sends exact PUT body on change", async () => {
    seedFixtures({
      [`${BASE}/inventory/settings`]: {
        costingMethod: "weighted_average",
        allowNegativeStock: false,
      },
    });
    await renderPage(InventoryPage);
    await flush(30);

    await openCostingDialog();

    await vi.waitFor(
      () => {
        expect(costingSelectTrigger()?.textContent).toMatch(/Weighted average/i);
      },
      { timeout: 5_000 }
    );

    await pickOption(costingSelectTrigger(), "FIFO (first in, first out)");

    await vi.waitFor(
      () => {
        expect(apiCalls("PUT")).toHaveLength(1);
      },
      { timeout: 5_000 }
    );
    expect(apiCalls("PUT")[0]).toEqual({
      method: "PUT",
      url: `${BASE}/inventory/settings`,
      body: { costingMethod: "fifo" },
    });
  });

  it("enables the costing form and saves default 200 settings on change", async () => {
    seedFixtures({
      [`${BASE}/inventory/settings`]: {
        costingMethod: "weighted_average",
        allowNegativeStock: false,
      },
    });
    await renderPage(InventoryPage);
    await flush(30);

    await openCostingDialog();

    await vi.waitFor(
      () => {
        expect(costingSelectTrigger()).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    expect(byTestId("costing-settings-error")).toBeNull();
    expect(byTestId("costing-settings-offline")).toBeNull();
    expect((costingSelectTrigger() as HTMLButtonElement).disabled).toBe(false);

    const negativeSwitch = document.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(negativeSwitch).not.toBeNull();
    expect(negativeSwitch!.disabled).toBe(false);
    await click(negativeSwitch);

    await vi.waitFor(
      () => {
        expect(apiCalls("PUT")).toHaveLength(1);
      },
      { timeout: 5_000 }
    );
    expect(apiCalls("PUT")[0]).toEqual({
      method: "PUT",
      url: `${BASE}/inventory/settings`,
      body: { allowNegativeStock: true },
    });
  });

  it("isolates costing settings across company switch and saves to company B", async () => {
    seedFixtures({
      [`${BASE}/inventory/settings`]: {
        costingMethod: "fifo",
        allowNegativeStock: true,
      },
      [`${BASE_B}/products`]: [PRODUCT_BOLT],
      [`${BASE_B}/inventory/settings`]: {
        costingMethod: "weighted_average",
        allowNegativeStock: false,
      },
    });
    await renderPage(InventoryPage);
    await flush(30);

    await openCostingDialog();

    await vi.waitFor(
      () => {
        expect(costingSelectTrigger()?.textContent).toMatch(/FIFO \(first in, first out\)/i);
      },
      { timeout: 5_000 }
    );

    mode.deferPath = `${BASE_B}/inventory/settings`;
    setWorkspaceCompany(COMPANY_B);
    await rerenderPage(InventoryPage);

    await vi.waitFor(
      () => {
        expect(byTestId("costing-settings-loading")).not.toBeNull();
        expect(mode.resolveDeferred).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    expect(costingSelectTrigger()).toBeNull();
    expect(document.body.textContent).not.toContain("FIFO");

    mode.deferPath = null;
    await act(async () => {
      mode.resolveDeferred?.();
    });

    await vi.waitFor(
      () => {
        expect(costingSelectTrigger()?.textContent).toMatch(/Weighted average/i);
      },
      { timeout: 5_000 }
    );

    await pickOption(costingSelectTrigger(), "FIFO (first in, first out)");

    await vi.waitFor(
      () => {
        expect(apiCalls("PUT")).toHaveLength(1);
      },
      { timeout: 5_000 }
    );
    expect(apiCalls("PUT")[0]).toEqual({
      method: "PUT",
      url: `${BASE_B}/inventory/settings`,
      body: { costingMethod: "fifo" },
    });
  });

  it("shows movements-error and no empty-state text when movements fail to load", async () => {
    mode.failSuffix = "/inventory-movements";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/movements/i);

    await vi.waitFor(
      () => {
        expect(byTestId("movements-error")).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    expect(byTestId("movements-error")?.getAttribute("role")).toBe("alert");
    expect(document.body.textContent).not.toMatch(/no (stock )?movements/i);
    expect(document.body.textContent).not.toContain("internal-boom");
  });

  it("does not show empty-state text when movements are paused offline", async () => {
    onlineManager.setOnline(false);
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/movements/i);

    await vi.waitFor(
      () => {
        expect(byTestId("list-query-waiting")).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    expect(document.body.textContent).not.toMatch(/no (stock )?movements/i);
  });

  it("renders movement rows with no error when movements load successfully", async () => {
    seedFixtures({
      [`${BASE}/inventory-movements`]: [
        {
          id: "m1",
          companyId: COMPANY_ID,
          productId: "p1",
          type: "purchase",
          quantity: 12,
          unitCost: 5,
          reference: "PO-101",
          notes: "Initial stock batch",
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    });
    await renderPage(InventoryPage);
    await flush(30);

    await openVisibleTab(/movements/i);

    await vi.waitFor(
      () => {
        expect(document.body.textContent).toContain("PO-101");
      },
      { timeout: 5_000 }
    );
    expect(document.body.textContent).toContain("Initial stock batch");
    expect(document.body.textContent).toContain("Bolt");
    expect(byTestId("movements-error")).toBeNull();
    expect(byTestId("list-query-waiting")).toBeNull();
  });

  it("disables transfer warehouse selectors and submit when warehouses fail", async () => {
    mode.failSuffix = "/warehouses";
    seedFixtures();
    await renderPage(InventoryPage);
    await flush(30);

    await openOverflowTab("tab-warehouses");

    await vi.waitFor(
      () => {
        expect(byTestId("warehouses-error")).not.toBeNull();
      },
      { timeout: 5_000 }
    );
    const fromTrigger = document.querySelector<HTMLButtonElement>('[aria-label="From"]');
    const toTrigger = document.querySelector<HTMLButtonElement>('[aria-label="To"]');
    expect(fromTrigger?.disabled).toBe(true);
    expect(toTrigger?.disabled).toBe(true);
    expect(buttonByText(/^submit$/i)?.disabled).toBe(true);
  });
});
