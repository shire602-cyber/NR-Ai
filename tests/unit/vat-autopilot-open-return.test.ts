// @vitest-environment jsdom
/**
 * T-704: a submitted or filed period calculated without a saved snapshot has no period id, yet the
 * user still gets the "Open return" link to the Returns tab.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  byTestId,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  setResponse,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";
import { permissionsForRole } from "../../shared/permissions";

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
const START = "2026-01-01T00:00:00.000Z";
const END = "2026-03-31T23:59:59.999Z";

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
});

const text = () => document.body.textContent ?? "";
const owner = {
  [`${C}/team/me`]: {
    role: "owner",
    permissions: permissionsForRole("owner"),
    grantableRoles: [],
    viaFirmAccess: false,
    userId: "u-1",
  },
};

const calc = {
  companyId: COMPANY_ID,
  periodId: null,
  snapshotSaved: false,
  period: { start: START, end: END, dueDate: "2026-04-28T00:00:00.000Z", frequency: "quarterly" },
  boxes: {
    standardRatedSales: 0,
    standardRatedVat: 0,
    zeroRatedSales: 0,
    exemptSales: 0,
    reverseChargeAmount: 0,
    reverseChargeVat: 0,
    totalOutputVat: 0,
    totalExpenses: 0,
    inputVatGross: 0,
    inputVatRecoverable: 0,
    inputVatIrrecoverable: 0,
    reverseChargeVatRecoverable: 0,
    totalInputVat: 0,
    netVatPayable: 0,
  },
  reconciliation: {
    outputVatLedger: 0,
    outputVatCalculated: 0,
    outputVatDelta: 0,
    inputVatLedger: 0,
    inputVatCalculated: 0,
    inputVatDelta: 0,
    hasDiscrepancy: false,
  },
  invoicesProcessed: 0,
  receiptsProcessed: 0,
  partialExemption: { exemptSupplyRatio: 0, recoverableRatio: 1 },
  vat201: {},
};

async function openCalculated(status: string) {
  setFixtures({
    [C]: { ...COMPANY },
    ...owner,
    [`/api/vat/autopilot/periods/${COMPANY_ID}`]: [
      {
        id: null,
        companyId: COMPANY_ID,
        periodStart: START,
        periodEnd: END,
        dueDate: "2026-04-28T00:00:00.000Z",
        frequency: "quarterly",
        status,
        outputVat: 0,
        inputVat: 0,
        netVatPayable: 0,
        calculatedAt: null,
        deadline: { daysUntilDue: -1, level: "ok", isOverdue: false },
        lifecycle: null,
      },
    ],
    [`/api/vat/autopilot/calculate/${COMPANY_ID}`]: calc,
  });
  // T-700: an owner (tax.submit) calculates with POST; the harness answers non-GET calls from here.
  setResponse(`/api/vat/autopilot/calculate/${COMPANY_ID}`, calc);
  const mod = await import("../../client/src/pages/VATAutopilot");
  await renderPage(mod.VatPeriodsPanel);
  await flush(5);
  const select = byTestId("button-select-vat-period-2026-01-01");
  expect(select).not.toBeNull();
  await act(async () => {
    select!.click();
  });
  await flush(5);
}

describe("T-704 Open return link without a period id", { timeout: 120_000 }, () => {
  it("shows for a filed period whose calculation saved no snapshot", async () => {
    await openCalculated("filed");
    expect(text()).toContain("submitted or filed");
    expect(byTestId("link-open-vat-return")).not.toBeNull();
  });

  it("shows the Paid badge for a paid period with no period id", async () => {
    await openCalculated("paid");
    // One "Paid" is the Periods table status, the other the badge beside the form actions.
    const paid = [...document.querySelectorAll("*")].filter(
      (e) => e.children.length <= 1 && e.textContent?.trim() === "Paid"
    );
    expect(paid.length).toBeGreaterThanOrEqual(2);
  });

  it("is not shown for a draft period", async () => {
    await openCalculated("draft");
    expect(byTestId("link-open-vat-return")).toBeNull();
  });
});
