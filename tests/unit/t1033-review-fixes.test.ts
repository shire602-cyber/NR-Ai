// @vitest-environment jsdom
/**
 * T-1032 / T-1033 review fixes: a skeleton never pulses forever after a price failure, the
 * comparison table shows a placeholder (not "unavailable") while prices load, and an API error
 * does not wait on the serverErrors catalog for longer than the cap.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPriceBook, setPriceBook } from "../../shared/plan-prices";
import { defaultPriceBook } from "../../shared/plan-price-defaults";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("T-1033 review fixes", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearPriceBook();
    vi.resetModules();
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setPriceBook(defaultPriceBook());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.doUnmock("../../client/src/lib/i18n");
  });

  it("WhenPriced with a skeleton fallback shows the unavailable state after a failed load", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline")))
    );
    const { WhenPriced } = await import("../../client/src/components/billing/PricesUnavailable");
    const skeleton = createElement("span", { "data-testid": "skeleton", "aria-busy": "true" });
    const render = () =>
      root.render(createElement(WhenPriced, { fallback: skeleton, children: () => null }));
    await act(async () => render());
    expect(container.querySelector('[data-testid="skeleton"]')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(container.querySelector('[data-testid="skeleton"]')).toBeNull();
    expect(container.querySelector('[data-testid="prices-unavailable"]')).not.toBeNull();
  });

  it("WhenPriced with failedFallback null shows nothing after a failed load", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline")))
    );
    const { WhenPriced } = await import("../../client/src/components/billing/PricesUnavailable");
    await act(async () =>
      root.render(
        createElement(WhenPriced, {
          fallback: createElement("i", { "data-testid": "skeleton" }),
          failedFallback: null,
          children: () => null,
        })
      )
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(container.innerHTML).toBe("");
  });

  it("ComparisonTable shows a placeholder, not 'unavailable', while prices load and none once the load failed", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline")))
    );
    const { ComparisonTable } =
      await import("../../client/src/components/marketing/phase/pages/ComparisonTable");
    await act(async () => {
      root.render(createElement(ComparisonTable, { base: "/en", locale: "en" }));
    });
    expect(container.textContent).not.toContain("Price unavailable");
    expect(container.querySelector('[data-testid="prices-loading"]')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(container.querySelector('[data-testid="prices-loading"]')).toBeNull();
  });

  it("an API error is thrown after the capped catalog wait even when the catalog never loads", async () => {
    vi.useFakeTimers();
    vi.doMock("../../client/src/lib/i18n", async () => ({
      ...(await vi.importActual<typeof import("../../client/src/lib/i18n")>(
        "../../client/src/lib/i18n"
      )),
      loadNamespaces: () => new Promise<void>(() => {}),
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Promise.resolve(
          new Response(JSON.stringify({ message: "Nope" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          })
        )
      )
    );
    const { apiRequest, ApiError } = await import("../../client/src/lib/queryClient");
    let result: unknown = "pending";
    void apiRequest("GET", "/api/x").then(
      () => (result = "ok"),
      (e) => (result = e)
    );
    await vi.advanceTimersByTimeAsync(3500);
    expect(result).toBeInstanceOf(ApiError);
    expect((result as InstanceType<typeof ApiError>).status).toBe(400);
  });
});
