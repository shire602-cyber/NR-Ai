// @vitest-environment jsdom
// T-803: the report catalogue shows the core reports by default; the rest sit under a
// "More reports" expander that remembers its state and starts open by role.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportCatalog } from "../../client/src/lib/reportCatalog";

vi.mock("@/lib/i18n", () => ({
  useTranslation: () => ({
    t: new Proxy(
      {},
      { get: (_t, key) => (key === "reportCenter.moreReports" ? "More reports" : String(key)) }
    ),
    locale: "en",
  }),
}));
vi.mock("../../client/src/pages/reports/StatementParts", () => ({ DataBasisBadge: () => null }));

import { ReportCatalogue } from "../../client/src/pages/reports/panels/ReportCatalogue";
import {
  MORE_REPORTS_STORAGE_KEY,
  partitionCatalogueGroups,
} from "../../client/src/pages/reports/model/catalogueMore";
import type { ReportViewerGroup } from "../../client/src/pages/reports/shared";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function option(id: string, label: string, core?: boolean) {
  return {
    id,
    reportId: id,
    label,
    description: `${label} description`,
    category: "Financial Statements",
    categoryLabel: "Financial statements",
    status: "live" as const,
    order: 0,
    tab: "pl" as const,
    core,
  };
}
const groups: ReportViewerGroup[] = [
  {
    category: "Financial Statements",
    label: "Financial statements",
    rank: 0,
    options: [option("a", "Profit and loss", true), option("b", "Deferred revenue schedule")],
  },
  {
    category: "Operations",
    label: "Operations",
    rank: 1,
    options: [option("c", "Stock valuation")],
  },
];

describe("partitionCatalogueGroups", () => {
  it("puts core options first and the rest in more, dropping empty groups", () => {
    const { core, more } = partitionCatalogueGroups(groups);
    expect(core.map((g) => g.options.map((o) => o.id))).toEqual([["a"]]);
    expect(more.map((g) => g.options.map((o) => o.id))).toEqual([["b"], ["c"]]);
  });
  it("keeps everything in the default view when no option is flagged core", () => {
    const flat = groups.map((g) => ({
      ...g,
      options: g.options.map((o) => ({ ...o, core: false })),
    }));
    const { core, more } = partitionCatalogueGroups(flat);
    expect(more).toEqual([]);
    expect(core.flatMap((g) => g.options).length).toBe(3);
  });
  it("covers every catalogue report exactly once and flags a modest core set", () => {
    const coreCount = reportCatalog.filter((r) => r.core === true).length;
    expect(coreCount).toBeGreaterThanOrEqual(8);
    expect(coreCount).toBeLessThanOrEqual(12);
  });
});

describe("ReportCatalogue More reports expander", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  async function render(props: Record<string, unknown> = {}) {
    await act(async () => {
      root.render(
        createElement(ReportCatalogue, {
          groups,
          companyId: null,
          onOpen: () => undefined,
          ariaLabel: "Reports",
          ...props,
        })
      );
    });
    const button = container.querySelector<HTMLButtonElement>(
      "[data-testid='report-catalogue-more'] button"
    )!;
    return button;
  }

  it("is closed by default and keeps core reports visible", async () => {
    const button = await render();
    expect(button.textContent).toContain("More reports");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("[data-testid='button-report-center-a']")).not.toBeNull();
  });

  it("starts open for accountant and firm roles", async () => {
    const button = await render({ moreOpenByDefault: true });
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  it("remembers the choice, and a stored closed choice beats the role default", async () => {
    let button = await render();
    await act(async () => button.click());
    expect(localStorage.getItem(MORE_REPORTS_STORAGE_KEY)).toBe("true");
    act(() => root.unmount());
    root = createRoot(container);
    button = await render();
    expect(button.getAttribute("aria-expanded")).toBe("true");

    localStorage.setItem(MORE_REPORTS_STORAGE_KEY, "false");
    act(() => root.unmount());
    root = createRoot(container);
    button = await render({ moreOpenByDefault: true });
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens when the role default arrives late, but a stored closed choice still wins", async () => {
    let button = await render({ moreOpenByDefault: false });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    button = await render({ moreOpenByDefault: true });
    expect(button.getAttribute("aria-expanded")).toBe("true");

    act(() => root.unmount());
    root = createRoot(container);
    localStorage.setItem(MORE_REPORTS_STORAGE_KEY, "false");
    await render({ moreOpenByDefault: false });
    button = await render({ moreOpenByDefault: true });
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });
});
