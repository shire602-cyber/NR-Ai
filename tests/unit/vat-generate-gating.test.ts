// @vitest-environment jsdom
/**
 * T-176: the server requires tax.submit to generate a VAT return (T-134), so the Generate
 * controls on the VAT filing screen and the workpaper panel are disabled, with the reason, for
 * roles without it. Renders the real page and panel with the access record that
 * GET /companies/:id/team/me returns for each role.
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
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";
import { COMPANY, COMPANY_ID } from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROFILE_PATH = `/api/companies/${COMPANY_ID}`;
let role: CompanyRole;
let container: HTMLDivElement;
let root: Root;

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
  await import("../../client/src/pages/VATFiling");
  await import("../../client/src/components/vat/VatWorkpaperPanel");
}, 120_000);

afterAll(() => queryClient.clear());

beforeEach(() => {
  queryClient.clear();
  useI18n.getState().setLocale("en");
  setAuthHint();
  queryClient.setQueryData(["/api/companies"], [{ ...COMPANY }]);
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
                  role,
                  permissions: permissionsForRole(role),
                  grantableRoles: [],
                  viaFirmAccess: false,
                }
              : path === `${PROFILE_PATH}/vat-returns`
                ? []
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

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const byId = (id: string) =>
  container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;

function seedAccess(r: CompanyRole, viaFirmAccess = false) {
  role = r;
  queryClient.setQueryData(companyAccessQueryKey(COMPANY_ID), {
    role: viaFirmAccess ? null : r,
    permissions: permissionsForRole(r),
    grantableRoles: [],
    viaFirmAccess,
  });
}

async function mountPage(r: CompanyRole, viaFirmAccess = false) {
  seedAccess(r, viaFirmAccess);
  const { default: VATFiling } = await import("../../client/src/pages/VATFiling");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ActiveCompanyProvider, null, createElement(VATFiling))
      )
    );
  });
  for (let i = 0; i < 100 && !byId("button-create-return"); i++) {
    await act(async () => new Promise((r2) => setTimeout(r2, 50)));
  }
  await settle();
}

async function mountPanel(r: CompanyRole) {
  seedAccess(r);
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
  for (let i = 0; i < 100 && !byId("button-generate-return-from-workpaper"); i++) {
    await act(async () => new Promise((r2) => setTimeout(r2, 50)));
  }
  await settle();
}

const NO_TAX_SUBMIT: CompanyRole[] = ["employee", "bookkeeper"];
const WITH_TAX_SUBMIT: CompanyRole[] = ["accountant", "owner"];

describe("T-176: role matrix matches the server rule", () => {
  it("only roles holding tax.submit may sign off; employees keep documents.write (draft <-> prepared)", () => {
    for (const r of NO_TAX_SUBMIT) expect(permissionsForRole(r)).not.toContain("tax.submit");
    for (const r of WITH_TAX_SUBMIT) expect(permissionsForRole(r)).toContain("tax.submit");
    expect(permissionsForRole("employee")).toContain("documents.write");
  });
});

describe("T-176: a viewer keeps the generic role reason", () => {
  it("viewer: Generate is disabled with the E3 role reason, not the tax.submit one", async () => {
    await mountPage("viewer");
    expect(byId("button-create-return")!.disabled).toBe(true);
    expect(byId("button-create-return")!.title).toMatch(/role does not allow/i);
  });

  it("viewer: workpaper Generate return keeps the generic reason", async () => {
    await mountPanel("viewer");
    const button = byId("button-generate-return-from-workpaper")!;
    expect(button.disabled).toBe(true);
    expect(button.title).toMatch(/role does not allow/i);
  });
});

describe("T-176: VAT filing Generate controls", () => {
  it.each(NO_TAX_SUBMIT)("%s: header Generate is disabled with the reason", async (r) => {
    await mountPage(r);
    const button = byId("button-create-return");
    expect(button).toBeTruthy();
    expect(button!.disabled).toBe(true);
    expect(button!.title).toMatch(/permission to submit tax returns/i);
  });

  it.each(WITH_TAX_SUBMIT)("%s: header Generate is enabled", async (r) => {
    await mountPage(r);
    expect(byId("button-create-return")!.disabled).toBe(false);
    expect(byId("button-create-return")!.title).toBe("");
  });

  it("NR firm access (no company role) sees the controls enabled", async () => {
    await mountPage("owner", true);
    expect(byId("button-create-return")!.disabled).toBe(false);
  });

  it("explains the reason in Arabic", async () => {
    useI18n.getState().setLocale("ar");
    await mountPage("employee");
    expect(byId("button-create-return")!.title).toContain("صلاحية تقديم الإقرارات الضريبية");
  });
});

describe("T-176: VAT workpaper Generate return control", () => {
  it.each(NO_TAX_SUBMIT)("%s: disabled with the reason", async (r) => {
    await mountPanel(r);
    const button = byId("button-generate-return-from-workpaper")!;
    expect(button.disabled).toBe(true);
    expect(button.title).toMatch(/permission to submit tax returns/i);
  });

  it.each(WITH_TAX_SUBMIT)("%s: not blocked by the role gate", async (r) => {
    await mountPanel(r);
    const button = byId("button-generate-return-from-workpaper")!;
    expect(button.getAttribute("data-permission-denied")).toBeNull();
    expect(button.title).toBe("");
  });
});
