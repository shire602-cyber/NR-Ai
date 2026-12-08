// @vitest-environment jsdom
/**
 * T-323: the server requires `tax.submit` for the VAT Autopilot period-status and adjustment
 * writes and for adding to the tax return archive (companyRolePolicy.ts), but the pages only
 * checked the trial read-only flag. A role without it (viewer, bookkeeper) now sees those controls
 * disabled with the role explanation; a role with it (owner, accountant) keeps them enabled.
 * Calculations, previews and file downloads stay ungated.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  apiCalls,
  byTestId,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  setResponse,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const DENIED = {
  en: "Your role does not allow this action.",
  ar: "دورك الحالي لا يتيح لك تنفيذ هذا الإجراء.",
};

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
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

const access = (role: CompanyRole) => ({
  [`${C}/team/me`]: {
    role,
    permissions: permissionsForRole(role),
    grantableRoles: [],
    viaFirmAccess: false,
  },
});

const PERIOD = {
  id: "p1",
  companyId: COMPANY_ID,
  periodStart: "2026-07-01",
  periodEnd: "2026-09-30",
  dueDate: "2026-10-28",
  frequency: "quarterly",
  status: "draft",
  outputVat: 50,
  inputVat: 0,
  netVatPayable: 50,
  deadline: { daysUntilDue: 1, level: "warning" },
  calculatedAt: "2026-09-30",
};
const CALC = {
  period: { start: "2026-07-01", end: "2026-09-30", dueDate: "2026-10-28", frequency: "quarterly" },
  periodId: "p1",
  reconciliation: { hasDiscrepancy: false },
  invoicesProcessed: 1,
  receiptsProcessed: 0,
  boxes: {
    standardRatedSales: 1000,
    standardRatedVat: 50,
    zeroRatedSales: 0,
    exemptSales: 0,
    reverseChargeAmount: 0,
    reverseChargeVat: 0,
    totalOutputVat: 50,
    totalExpenses: 0,
    inputVatRecoverable: 0,
    reverseChargeVatRecoverable: 0,
    inputVatIrrecoverable: 0,
    totalInputVat: 0,
    netVatPayable: 50,
  },
};

async function renderAutopilot(role: CompanyRole) {
  setFixtures({
    [C]: COMPANY,
    ...access(role),
    [`/api/vat/autopilot/periods/${COMPANY_ID}`]: [PERIOD],
    [`/api/vat/autopilot/calculate/${COMPANY_ID}`]: CALC,
  });
  // T-700: the Calculate button saves the snapshot with a POST.
  setResponse(`/api/vat/autopilot/calculate/${COMPANY_ID}`, CALC);
  const { VatPeriodsPanel } = await import("../../client/src/pages/VATAutopilot.tsx");
  await renderPage(VatPeriodsPanel);
  await flush(5);
  await click(byTestId("button-select-vat-period-2026-07-01"));
  await flush(5);
}

async function renderArchive(role: CompanyRole) {
  setFixtures({ [C]: COMPANY, ...access(role), [`${C}/tax-returns-archive`]: [] });
  const mod = await import("../../client/src/pages/TaxReturnArchive.tsx");
  await renderPage(mod.default);
  await flush(5);
}

describe.each(["en", "ar"] as const)("tax.submit gating (%s)", (locale) => {
  beforeEach(() => useI18n.getState().setLocale(locale));

  describe("VAT Autopilot periods", () => {
    it.each(["viewer", "bookkeeper"] as const)("disables writes for %s", async (role) => {
      await renderAutopilot(role);
      const markReady = byTestId("button-mark-ready") as HTMLButtonElement | null;
      expect(markReady).not.toBeNull();
      expect(markReady!.disabled).toBe(true);
      expect(markReady!.getAttribute("data-permission-denied")).toBe("true");
      expect(markReady!.getAttribute("title")).toBe(DENIED[locale]);
      // the adjustment opener sits next to mark-ready and carries the same gate
      const denied = document.querySelectorAll<HTMLButtonElement>(
        'button[data-permission-denied="true"]'
      );
      expect(denied.length).toBe(2);
      expect([...denied].every((b) => b.disabled)).toBe(true);
    });

    // T-700: without tax.submit the calculation is the read-only GET preview (no 403 on a POST).
    it.each(["viewer", "bookkeeper", "employee", "approver"] as const)(
      "%s previews the VAT calculation with GET",
      async (role) => {
        await renderAutopilot(role);
        const calc = apiCalls().filter((c) => c.url.startsWith(`/api/vat/autopilot/calculate/`));
        expect(calc.length).toBeGreaterThan(0);
        expect(calc.every((c) => c.method === "GET")).toBe(true);
      }
    );

    it.each(["owner", "accountant"] as const)(
      "%s saves the VAT calculation with POST",
      async (role) => {
        await renderAutopilot(role);
        const calc = apiCalls().filter((c) => c.url.startsWith(`/api/vat/autopilot/calculate/`));
        expect(calc.some((c) => c.method === "POST")).toBe(true);
      }
    );

    it.each(["owner", "accountant"] as const)("keeps writes enabled for %s", async (role) => {
      await renderAutopilot(role);
      const markReady = byTestId("button-mark-ready") as HTMLButtonElement | null;
      expect(markReady).not.toBeNull();
      expect(markReady!.disabled).toBe(false);
      expect(document.querySelector('[data-permission-denied="true"]')).toBeNull();
    });
  });

  describe("Tax return archive", () => {
    it.each(["viewer", "bookkeeper"] as const)("disables add for %s", async (role) => {
      await renderArchive(role);
      const add = byTestId("button-add-return") as HTMLButtonElement | null;
      expect(add).not.toBeNull();
      expect(add!.disabled).toBe(true);
      expect(add!.getAttribute("data-permission-denied")).toBe("true");
      expect(add!.getAttribute("title")).toBe(DENIED[locale]);
    });

    it.each(["owner", "accountant"] as const)("keeps add enabled for %s", async (role) => {
      await renderArchive(role);
      const add = byTestId("button-add-return") as HTMLButtonElement | null;
      expect(add).not.toBeNull();
      expect(add!.disabled).toBe(false);
      expect(add!.hasAttribute("data-permission-denied")).toBe(false);
      await click(add);
      await flush(5);
      const confirm = byTestId("button-confirm-add") as HTMLButtonElement | null;
      expect(confirm).not.toBeNull();
      expect(confirm!.hasAttribute("data-permission-denied")).toBe(false);
    });
  });
});
