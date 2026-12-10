// @vitest-environment jsdom
/**
 * T-1032 + T-1033: public pages paint without blocking on the price book, showing a neutral
 * loading placeholder while prices fetch and "prices unavailable" only after failure; the
 * `serverErrors` catalog loads on demand instead of at boot.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPriceBook, setPriceBook, tryPriceBook } from "../../shared/plan-prices";
import { defaultPriceBook } from "../../shared/plan-price-defaults";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("T-1032 / T-1033 first-load price status and on-demand serverErrors", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearPriceBook();
    vi.resetModules();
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
  });

  it("reports loading before any load and never ready for an empty price book", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {}))
    );
    const { loadPriceBook, priceBookStatus } = await import("../../client/src/lib/priceBook");
    expect(tryPriceBook()).toBeNull();
    expect(priceBookStatus()).toBe("loading");
    expect(priceBookStatus()).not.toBe("ready");
    void loadPriceBook();
    expect(priceBookStatus()).toBe("loading");
    expect(priceBookStatus()).not.toBe("ready");
  });

  it("renders a neutral loading placeholder with no text or digits while loading", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {}))
    );
    const { WhenPriced } = await import("../../client/src/components/billing/PricesUnavailable");
    await act(async () => {
      root.render(
        createElement(WhenPriced, {
          children: () => createElement("span", null, "AED 55"),
        })
      );
    });
    const loading = container.querySelector('[data-testid="prices-loading"]');
    expect(loading).not.toBeNull();
    expect(loading?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector('[data-testid="prices-unavailable"]')).toBeNull();
    expect(container.textContent).toBe("");
    expect(container.textContent).not.toMatch(/AED|\d/);

    await act(async () => {
      root.render(
        createElement(WhenPriced, {
          fallback: null,
          children: () => createElement("span", null, "AED 55"),
        })
      );
    });
    expect(container.querySelector('[data-testid="prices-loading"]')).toBeNull();
    expect(container.querySelector('[data-testid="prices-unavailable"]')).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("renders prices-unavailable after the price fetch fails all attempts", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(() => Promise.reject(new Error("offline")));
    vi.stubGlobal("fetch", fetchMock);
    const { WhenPriced } = await import("../../client/src/components/billing/PricesUnavailable");
    await act(async () => {
      root.render(
        createElement(WhenPriced, {
          children: () => createElement("span", null, "AED 55"),
        })
      );
    });
    expect(container.querySelector('[data-testid="prices-loading"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="prices-unavailable"]')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[data-testid="prices-loading"]')).toBeNull();
    expect(container.querySelector('[data-testid="prices-unavailable"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/\d/);
  });

  it("excludes serverErrors from /portal/join boot namespaces", async () => {
    const { namespacesForPath } = await import("../../client/src/lib/i18n");
    const ns = namespacesForPath("/portal/join");
    expect(ns).not.toBeNull();
    expect(ns).toContain("portal");
    expect(ns).not.toContain("serverErrors");
  });

  it("keeps serverErrors out of loadLocale and loads it on demand", async () => {
    const i18n = await import("../../client/src/lib/i18n");
    const { SERVER_ERROR_NAMESPACES } = await import("../../client/src/lib/validation-messages");
    await i18n.loadLocale("en");
    expect(i18n.isLocaleLoaded("en")).toBe(true);
    expect(i18n.t.en["serverErrors.ACCOUNT_NOT_FOUND"]).toBeUndefined();
    await i18n.loadNamespaces("en", SERVER_ERROR_NAMESPACES);
    expect(i18n.t.en["serverErrors.ACCOUNT_NOT_FOUND"]).toBeTruthy();
  });
});
