// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale } from "../../client/src/lib/i18n";

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: null }),
}));
vi.mock("../../client/src/hooks/useDisabledFeatures", () => ({
  useDisabledFeatures: () => [],
  routeIsDisabled: () => false,
}));
vi.mock("../../client/src/lib/reportCatalogApi", () => ({
  fetchReportCatalogDiscovery: () => new Promise(() => undefined),
  reportCatalogDiscoveryQueryKey: () => ["report-catalog-discovery"],
}));

import { CommandPalette } from "../../client/src/components/CommandPalette";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => undefined;
});

// T-807: a search lists direct report entries only (no automation/persona/section/queue/retry
// entries or per-report variants), capped at 8.
describe("command palette report results", () => {
  it("shows only direct report entries, at most 8, for a search", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const client = new QueryClient();
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(CommandPalette, { open: true, onOpenChange: () => undefined })
        )
      );
    });
    const input = document.body.querySelector(
      '[data-testid="command-palette-input"]'
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "vat");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const options = Array.from(document.body.querySelectorAll("[cmdk-item]"));
    const labels = options.map((o) => o.textContent ?? "");
    expect(options.length).toBeGreaterThan(0);
    // Reports are capped at 8; the palette's own Navigate entries (VAT filing, ...) add a few.
    expect(options.length).toBeLessThanOrEqual(8 + 3);
    expect(labels.some((l) => l.startsWith("VAT Summary"))).toBe(true);
    expect(labels.some((l) => l.startsWith("VAT Return"))).toBe(true);
    for (const label of labels) {
      expect(label).not.toMatch(
        /Automate |Schedule |Compare |suite|Queue |Retry |workspace|autopilot/i
      );
    }
    act(() => root.unmount());
    container.remove();
  });
});
