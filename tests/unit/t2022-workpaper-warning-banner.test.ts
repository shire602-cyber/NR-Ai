// @vitest-environment jsdom
/**
 * T-2022: the VAT workpaper panel shows the server's `warnings` (IMPORT_RECOVERY_MIRROR_OFF) in a
 * banner, English copy in English and the serverErrors catalog copy in Arabic.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveCompanyProvider } from "../../client/src/components/ActiveCompanyProvider";
import { setAuthHint } from "../../client/src/lib/authHint";
import { companyAccessQueryKey } from "../../client/src/lib/auth";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { permissionsForRole } from "../../shared/permissions";
import { COMPANY, COMPANY_ID } from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROFILE_PATH = `/api/companies/${COMPANY_ID}`;
const WP_ID = "22222222-2222-4222-8222-222222222222";
const ENGLISH =
  "An import recovery row is approved, so the automatic import VAT recovery in Box 13 is off for all manual imports in this workpaper. Enter one recovery row per import, covering all the recoverable import VAT.";
let container: HTMLDivElement;
let root: Root;
let withWarning = true;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  await import("../../client/src/components/vat/VatWorkpaperPanel");
}, 120_000);

afterAll(() => queryClient.clear());

beforeEach(() => {
  queryClient.clear();
  useI18n.getState().setLocale("en");
  setAuthHint();
  queryClient.setQueryData(["/api/companies"], [{ ...COMPANY }]);
  queryClient.setQueryData(companyAccessQueryKey(COMPANY_ID), {
    role: "owner",
    permissions: permissionsForRole("owner"),
    grantableRoles: [],
    viaFirmAccess: false,
  });
  const summary = {
    id: WP_ID,
    companyId: COMPANY_ID,
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
    dueDate: "2026-10-28",
    status: "draft",
    generatedVatReturnId: null,
    totalsSnapshot: {},
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const body =
        path === "/api/companies"
          ? [{ ...COMPANY }]
          : path === PROFILE_PATH
            ? { ...COMPANY }
            : path === `${PROFILE_PATH}/team/me`
              ? {
                  role: "owner",
                  permissions: permissionsForRole("owner"),
                  grantableRoles: [],
                  viaFirmAccess: false,
                }
              : path === `${PROFILE_PATH}/vat-workpapers`
                ? { workpapers: [summary] }
                : path === `${PROFILE_PATH}/vat-workpapers/${WP_ID}`
                  ? {
                      workpaper: summary,
                      company: null,
                      rows: [],
                      totals: {},
                      warnings: withWarning
                        ? [{ code: "IMPORT_RECOVERY_MIRROR_OFF", message: ENGLISH }]
                        : [],
                    }
                  : null;
      return new Response(JSON.stringify(body ?? { message: "not found" }), {
        status: body === null ? 404 : 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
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

const banner = () =>
  container.querySelector('[data-testid="vat-workpaper-warning-IMPORT_RECOVERY_MIRROR_OFF"]');

async function mountPanel() {
  const { default: VatWorkpaperPanel } =
    await import("../../client/src/components/vat/VatWorkpaperPanel");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          ActiveCompanyProvider,
          null,
          createElement(VatWorkpaperPanel, {
            companyId: COMPANY_ID,
            canGenerateVatReturn: true,
            defaultPeriodStart: new Date("2026-07-01"),
            defaultPeriodEnd: new Date("2026-09-30"),
          })
        )
      )
    );
  });
  for (let i = 0; i < 100 && !container.querySelector('[data-testid="vat-workpaper-panel"]'); i++)
    await act(async () => new Promise((r) => setTimeout(r, 50)));
  for (let i = 0; i < 40; i++) await act(async () => new Promise((r) => setTimeout(r, 25)));
}

describe("T-2022 workpaper warning banner", () => {
  it("shows the server message in English", async () => {
    await mountPanel();
    expect(banner()?.textContent).toBe(ENGLISH);
  });

  it("shows the catalog Arabic copy, not the English server text, in Arabic mode", async () => {
    useI18n.getState().setLocale("ar");
    await mountPanel();
    const text = banner()?.textContent ?? "";
    expect(text).toContain("استرداد");
    expect(text).not.toContain("import recovery");
  });

  it("renders no banner without warnings", async () => {
    withWarning = false;
    try {
      await mountPanel();
      expect(banner()).toBeNull();
    } finally {
      withWarning = true;
    }
  });
});
