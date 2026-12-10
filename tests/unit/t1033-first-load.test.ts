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

  it("returns the Arabic fallback without English text when serverErrors is not loaded", async () => {
    vi.doMock("../../client/src/lib/i18n", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../client/src/lib/i18n")>();
      return {
        ...actual,
        loadNamespaces: async (locale: "en" | "ar", namespaces: readonly string[]) => {
          const allowed = namespaces.filter((ns) => ns !== "serverErrors");
          if (allowed.length) await actual.loadNamespaces(locale, allowed);
          if (namespaces.includes("serverErrors")) {
            throw new Error("serverErrors chunk failed");
          }
        },
      };
    });
    try {
      const i18n = await import("../../client/src/lib/i18n");
      i18n.useI18n.setState({ locale: "ar" });
      const { serverErrorMessage } = await import("../../client/src/lib/validation-messages");
      const ARABIC_FALLBACK = "تعذّر تسجيل الدخول. حاول مرة أخرى.";
      const message = await serverErrorMessage(
        { code: "INVALID_CREDENTIALS", message: "Invalid email or password" },
        ARABIC_FALLBACK
      );
      expect(i18n.t.ar["serverErrors.INVALID_CREDENTIALS"]).toBeUndefined();
      expect(message).toBe(ARABIC_FALLBACK);
      expect(message).not.toMatch(/[A-Za-z]/);
    } finally {
      vi.doUnmock("../../client/src/lib/i18n");
    }
  });

  it("returns the Arabic catalog copy after ensureServerErrorCopy loads serverErrors", async () => {
    const i18n = await import("../../client/src/lib/i18n");
    i18n.useI18n.setState({ locale: "ar" });
    const { ensureServerErrorCopy, serverErrorMessage } =
      await import("../../client/src/lib/validation-messages");
    const ARABIC_FALLBACK = "تعذّر تسجيل الدخول. حاول مرة أخرى.";
    await ensureServerErrorCopy();
    const message = await serverErrorMessage(
      { code: "INVALID_CREDENTIALS", message: "Invalid email or password" },
      ARABIC_FALLBACK
    );
    expect(message).toMatch(/[\u0600-\u06FF]/);
    expect(message).not.toBe(ARABIC_FALLBACK);
    expect(message).not.toMatch(/[A-Za-z]/);
  });

  it("returns the Arabic 5xx status sentence from failedResponseMessage when serverErrors is not loaded", async () => {
    vi.doMock("../../client/src/lib/i18n", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../client/src/lib/i18n")>();
      return {
        ...actual,
        loadNamespaces: async (locale: "en" | "ar", namespaces: readonly string[]) => {
          const allowed = namespaces.filter((ns) => ns !== "serverErrors");
          if (allowed.length) await actual.loadNamespaces(locale, allowed);
          if (namespaces.includes("serverErrors")) {
            throw new Error("serverErrors chunk failed");
          }
        },
      };
    });
    try {
      const i18n = await import("../../client/src/lib/i18n");
      i18n.useI18n.setState({ locale: "ar" });
      const { failedResponseMessage } = await import("../../client/src/lib/validation-messages");
      const message = await failedResponseMessage(500, undefined, "English server text");
      expect(i18n.t.ar["serverErrors.INVALID_CREDENTIALS"]).toBeUndefined();
      expect(message).toMatch(/[\u0600-\u06FF]/);
      expect(message).not.toBe("English server text");
      expect(message).not.toMatch(/[A-Za-z]/);
    } finally {
      vi.doUnmock("../../client/src/lib/i18n");
    }
  });
});
