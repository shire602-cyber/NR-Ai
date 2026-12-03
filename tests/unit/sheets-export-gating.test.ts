// @vitest-environment jsdom
/**
 * T-339: POST /api/integrations/google-sheets/export/custom needs settings.company on the server
 * (companyRolePolicy). Roles without it (accountant, bookkeeper, viewer) see the Receipts
 * "Export to Google Sheets" item disabled with the role explanation; Excel stays enabled; owner
 * and admin can export.
 */ import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";
import enCommon from "../../client/src/locales/en/common.json";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const RECEIPT = "r0000000-0000-4000-8000-000000000339";
const NO_PERMISSION = (enCommon as Record<string, string>)["common.noPermission"];

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as any).ResizeObserver ??= class {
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
});
beforeEach(() => resetHarness());
afterEach(async () => {
  await unmountPage();
  useI18n.getState().setLocale("en");
});

const FIXTURES: Record<string, unknown> = {
  [C]: COMPANY,
  [`${C}/receipts`]: [
    {
      id: RECEIPT,
      companyId: COMPANY_ID,
      merchant: "Cafe Dubai",
      amount: 52.5,
      currency: "AED",
      date: "2026-11-01T00:00:00.000Z",
      category: "Meals",
      posted: false,
      status: "pending",
    },
  ],
  [`${C}/accounts`]: [],
  [`${C}/bank-accounts`]: [],
};

async function renderAs(role: CompanyRole) {
  setFixtures({
    ...FIXTURES,
    [`${C}/team/me`]: {
      role,
      permissions: permissionsForRole(role),
      grantableRoles: [],
      viaFirmAccess: false,
    },
  });
  const mod = await import("../../client/src/pages/Receipts.tsx");
  await renderPage(mod.default);
  await flushUntil(
    () => !!document.querySelector('[data-testid="button-export-expenses"]'),
    10_000
  );
  const trigger = document.querySelector<HTMLButtonElement>(
    '[data-testid="button-export-expenses"]'
  )!;
  await act(async () => {
    trigger.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
    );
  });
  await flushUntil(
    () => !!document.querySelector('[data-testid="menu-export-expenses-sheets"]'),
    5_000
  );
  return {
    sheets: document.querySelector<HTMLElement>('[data-testid="menu-export-expenses-sheets"]'),
    excel: document.querySelector<HTMLElement>('[data-testid="menu-export-expenses-excel"]'),
  };
}

describe("T-339 Google Sheets export gating", () => {
  for (const role of ["accountant", "bookkeeper", "viewer"] as const) {
    it(`${role}: Sheets item is disabled with the reason, Excel stays enabled`, async () => {
      const { sheets, excel } = await renderAs(role);
      expect(sheets).not.toBeNull();
      expect(sheets!.getAttribute("data-disabled")).not.toBeNull();
      expect(sheets!.getAttribute("aria-disabled")).toBe("true");
      expect(sheets!.getAttribute("data-permission-denied")).toBe("true");
      expect(sheets!.getAttribute("title")).toBe(NO_PERMISSION);
      expect(excel!.getAttribute("data-disabled")).toBeNull();
    }, 120_000);
  }
  for (const role of ["owner", "admin"] as const) {
    it(`${role}: Sheets item is enabled`, async () => {
      const { sheets } = await renderAs(role);
      expect(sheets).not.toBeNull();
      expect(sheets!.getAttribute("data-disabled")).toBeNull();
      expect(sheets!.hasAttribute("data-permission-denied")).toBe(false);
    }, 120_000);
  }
});
