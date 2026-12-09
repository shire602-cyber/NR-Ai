// @vitest-environment jsdom
/**
 * T-2022: the firm VAT workpaper detail surfaces server warnings (such as
 * IMPORT_RECOVERY_MIRROR_OFF) as a warning banner above the totals tiles,
 * localized via serverErrors.<code> with fallback to the server message.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isLocaleLoaded,
  loadFirmNamespaces,
  setPublicBootScope,
  t,
  useI18n,
  type Locale,
} from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WP_ID = "wp-1";
const CLIENT_ID = "client-1";
let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as unknown as Record<string, unknown>).scrollIntoView ??= () => {};
  (Element.prototype as unknown as Record<string, unknown>).hasPointerCapture ??= () => false;
  (Element.prototype as unknown as Record<string, unknown>).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  window.history.replaceState({}, "", "/firm/clients");
  setPublicBootScope("/firm/clients");
  await import("../../client/src/pages/firm/portfolio/VatWorkspace");
}, 120_000);

afterAll(() => {
  queryClient.clear();
  setPublicBootScope("/__app");
});

type WarningItem = { code: string; message: string };

function mockFetch(warnings?: WarningItem[]) {
  const summary = {
    id: WP_ID,
    companyId: CLIENT_ID,
    companyName: "Client LLC",
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
    dueDate: "2026-04-28",
    status: "draft",
    generatedVatReturnId: null,
    totalsSnapshot: {},
    updatedAt: "2026-04-01T00:00:00.000Z",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const path = url.pathname;
      const detail: Record<string, unknown> = {
        workpaper: summary,
        company: { id: CLIENT_ID, name: "Client LLC", trnVatNumber: null },
        rows: [],
        attachments: [],
        totals: {},
        accessLevel: "full",
      };
      if (warnings !== undefined) {
        detail.warnings = warnings;
      }
      const body =
        path === "/api/firm/context"
          ? { membership: { firm: { name: "Firm" }, role: "reviewer", permissions: [] } }
          : path === "/api/firm/vat-workpapers"
            ? { workpapers: [summary] }
            : path === `/api/firm/vat-workpapers/${WP_ID}`
              ? detail
              : {};
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
}

beforeEach(() => {
  window.history.replaceState({}, "", "/firm/clients");
  setPublicBootScope("/firm/clients");
  queryClient.clear();
  useI18n.getState().setLocale("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

async function mount(warnings: WarningItem[] | undefined, locale: Locale = "en") {
  window.history.replaceState({}, "", "/firm/clients");
  setPublicBootScope("/firm/clients");
  await loadFirmNamespaces(locale);
  await act(async () => {
    useI18n.getState().setLocale(locale);
  });
  mockFetch(warnings);
  const { VatWorkspaceDialog } = await import("../../client/src/pages/firm/portfolio/VatWorkspace");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(VatWorkspaceDialog, {
          client: { id: CLIENT_ID, name: "Client LLC" } as never,
          ops: undefined,
          open: true,
          onOpenChange: () => {},
        })
      )
    );
  });
  for (
    let i = 0;
    i < 100 &&
    (!queryClient.getQueryData(["/api/firm/vat-workpapers/detail", WP_ID]) ||
      !document.body.querySelector('[data-testid="vat-workpaper-box14-compare"]') ||
      !t[locale]["serverErrors.IMPORT_RECOVERY_MIRROR_OFF"]);
    i++
  ) {
    await act(async () => new Promise((r) => setTimeout(r, 30)));
  }
  for (let i = 0; i < 5; i++) {
    await act(async () => new Promise((r) => setTimeout(r, 20)));
  }
  return document.body.querySelector(
    '[data-testid="vat-workpaper-warnings"]'
  ) as HTMLElement | null;
}

describe("T-2022 firm VAT workpaper warning banner", () => {
  it(
    "renders the English localized copy for IMPORT_RECOVERY_MIRROR_OFF",
    { timeout: 30_000 },
    async () => {
      await loadFirmNamespaces("en");
      expect(isLocaleLoaded("en")).toBe(false);
      expect(t.en["serverErrors.IMPORT_RECOVERY_MIRROR_OFF"]).toBeUndefined();
      const warnings = [{ code: "IMPORT_RECOVERY_MIRROR_OFF", message: "server text" }];

      const banner = await mount(warnings, "en");

      expect(banner).not.toBeNull();
      expect(banner!.textContent).toContain("automatic import VAT recovery in Box 13 is off");
      expect(isLocaleLoaded("en")).toBe(false);
    }
  );

  it(
    "renders the Arabic localized copy for IMPORT_RECOVERY_MIRROR_OFF under firm namespaces only",
    { timeout: 30_000 },
    async () => {
      await loadFirmNamespaces("ar");
      expect(isLocaleLoaded("ar")).toBe(false);
      expect(t.ar["serverErrors.IMPORT_RECOVERY_MIRROR_OFF"]).toBeUndefined();
      const warnings = [{ code: "IMPORT_RECOVERY_MIRROR_OFF", message: "server text" }];

      const banner = await mount(warnings, "ar");

      expect(banner).not.toBeNull();
      expect(banner!.textContent).toContain("الخانة 13");
      expect(isLocaleLoaded("ar")).toBe(false);
    }
  );

  it("renders no banner when warnings is empty", { timeout: 30_000 }, async () => {
    const banner = await mount([], "en");

    expect(banner).toBeNull();
  });

  it("renders no banner when the warnings field is missing", { timeout: 30_000 }, async () => {
    const banner = await mount(undefined, "en");

    expect(banner).toBeNull();
  });

  it(
    "falls back to the server message for an unknown warning code",
    { timeout: 30_000 },
    async () => {
      const warnings = [{ code: "UNKNOWN_CODE_X", message: "server text" }];

      const banner = await mount(warnings, "en");

      expect(banner).not.toBeNull();
      expect(banner!.textContent).toContain("server text");
    }
  );
});
