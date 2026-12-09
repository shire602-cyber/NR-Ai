// @vitest-environment jsdom
/**
 * Inventory valuation tab (T-885 review): the "Below reorder point" list comes from the server's
 * /inventory/reorder (current_stock <= reorder_point) with a suggested order quantity. It is not
 * the same set as the Low stock chip, so it stays available behind a collapsed section whose title
 * carries the count.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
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

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type InventoryComponent = typeof import("../../client/src/pages/Inventory").default;
let InventoryPage: InventoryComponent;

beforeAll(async () => {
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

describe("inventory below reorder point section", { timeout: 90_000 }, () => {
  it("counts a product at its reorder point while collapsed and lists it once opened", async () => {
    setFixtures({
      [`${BASE}/products`]: [],
      [`${BASE}/inventory/valuation`]: { rows: [], total: "0.00" },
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
    await renderPage(InventoryPage);
    await flush(30);

    const tab = [...document.querySelectorAll('[role="tab"]')].find((t) =>
      /valuation/i.test(t.textContent ?? "")
    ) as HTMLElement;
    await act(async () => {
      tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await flush(30);

    expect(byTestId("reorder-count")?.textContent).toContain("1");
    expect(document.body.textContent).not.toContain("Bolt");

    await click(byTestId("toggle-reorder"));
    expect(document.body.textContent).toContain("Bolt");
    expect(document.body.textContent).toContain("20");
    expect(document.body.textContent?.match(/Bolt/g)).toHaveLength(1);
  });
});
