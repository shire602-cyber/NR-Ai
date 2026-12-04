// @vitest-environment jsdom
/**
 * T-314: the Receipts "Post" action needs ledger.post on the server (companyRolePolicy), so
 * employees and viewers (who can upload receipts) see it disabled with the role explanation
 * instead of a dialog that ends in a 403. Edit stays enabled; bookkeeper and owner can post.
 */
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
import arCommon from "../../client/src/locales/ar/common.json";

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
const RECEIPT = "r0000000-0000-4000-8000-000000000314";
const NO_PERMISSION = {
  en: (enCommon as Record<string, string>)["common.noPermission"],
  ar: (arCommon as Record<string, string>)["common.noPermission"],
};

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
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

async function renderAs(role: CompanyRole, locale: "en" | "ar") {
  useI18n.getState().setLocale(locale);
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
    () => !!document.querySelector(`[data-testid="button-post-receipt-${RECEIPT}"]`),
    10_000
  ).catch(() => console.log("DOM", document.body.innerHTML.slice(0, 1500)));
  return {
    post: document.querySelector<HTMLButtonElement>(
      `[data-testid="button-post-receipt-${RECEIPT}"]`
    ),
  };
}

describe("T-314 Receipts post gating", { timeout: 40_000 }, () => {
  for (const locale of ["en", "ar"] as const) {
    for (const role of ["employee", "viewer"] as const) {
      it(`${role} (${locale}): Post is disabled with the reason`, async () => {
        const { post } = await renderAs(role, locale);
        if (!post) console.log("DOM", document.body.textContent?.slice(0, 600));
        expect(post).not.toBeNull();
        expect(post!.disabled).toBe(true);
        expect(post!.getAttribute("data-permission-denied")).toBe("true");
        expect(post!.getAttribute("title")).toBe(NO_PERMISSION[locale]);
      });
    }
    for (const role of ["bookkeeper", "owner"] as const) {
      it(`${role} (${locale}): Post is enabled`, async () => {
        const { post } = await renderAs(role, locale);
        if (!post) console.log("DOM", document.body.textContent?.slice(0, 600));
        expect(post).not.toBeNull();
        expect(post!.disabled).toBe(false);
        expect(post!.hasAttribute("data-permission-denied")).toBe(false);
      });
    }
  }
});
