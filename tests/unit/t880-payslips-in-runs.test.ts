// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  buttonByText,
  byTestId,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole } from "../../shared/permissions";
import hrEn from "../../client/src/locales/en/hr.json";

const mockState = vi.hoisted(() => ({ search: "", stubRunsTab: false }));

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("wouter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("wouter")>();
  return {
    ...actual,
    useSearch: () => mockState.search,
  };
});
vi.mock("../../client/src/pages/payroll/RunsTab", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/pages/payroll/RunsTab")>();
  return {
    ...actual,
    RunsTab: (props: { companyId: string }) =>
      mockState.stubRunsTab
        ? createElement("div", { "data-testid": "stub-runs-tab" })
        : createElement(actual.RunsTab, props),
  };
});
vi.mock("../../client/src/pages/payroll/EmployeesTab", () => ({
  EmployeesTab: () => createElement("div", { "data-testid": "stub-employees-tab" }),
}));
vi.mock("../../client/src/pages/payroll/LeaveTab", () => ({
  LeaveTab: () => createElement("div", { "data-testid": "stub-leave-tab" }),
}));
vi.mock("../../client/src/pages/payroll/SettlementTab", () => ({
  SettlementTab: () => createElement("div", { "data-testid": "stub-settlement-tab" }),
}));
vi.mock("../../client/src/pages/payroll/WpsTab", () => ({
  WpsTab: () => createElement("div", { "data-testid": "stub-wps-tab" }),
}));
vi.mock("../../client/src/pages/payroll/PensionTab", () => ({
  PensionTab: () => createElement("div", { "data-testid": "stub-pension-tab" }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const T = 120_000;
const RUN = "r0000000-0000-4000-8000-000000000880";
const ITEM = "i0000000-0000-4000-8000-000000000880";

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
}, T);

beforeEach(() => {
  resetHarness();
  mockState.search = "";
  mockState.stubRunsTab = false;
  useI18n.getState().setLocale("en");
});

afterEach(async () => {
  await unmountPage();
});

const byLabel = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].filter(
    (b) => b.getAttribute("aria-label") === label
  );

function ownerAccess() {
  return {
    [`${C}/team/me`]: {
      role: "owner",
      permissions: permissionsForRole("owner"),
      grantableRoles: [],
      viaFirmAccess: false,
    },
  };
}

function runFixtures(status: string) {
  return {
    ...ownerAccess(),
    [`${C}/accounts`]: [],
    [`${C}/payroll-runs`]: [
      {
        id: RUN,
        period_month: 10,
        period_year: 2026,
        status,
        wps_status: "not_submitted",
        total_net: "5000",
        employee_count: 1,
      },
    ],
    [`/api/payroll-runs/${RUN}/items`]: [],
    [`/api/payroll-runs/${RUN}/payslips`]: [
      {
        id: ITEM,
        employee_name: "Sara Ali",
        email: "sara@example.com",
        net_salary: "5000",
        payslip_emailed_at: null,
      },
    ],
  };
}

async function openRunDetail(status: string) {
  mockState.stubRunsTab = false;
  setFixtures(runFixtures(status));
  const { RunsTab } = await import("../../client/src/pages/payroll/RunsTab");
  await renderPage(RunsTab, { companyId: COMPANY_ID });
  await flush(5);
  await click(byLabel(hrEn["hr.view"])[0] ?? null);
  await flush(5);
}

describe("T-880 payslips in payroll run detail", () => {
  it(
    "shows Email payslips, Download payslip and Self-service link for an approved run",
    async () => {
      await openRunDetail("approved");
      expect(buttonByText(new RegExp(`^${hrEn["hr.emailPayslips"]}$`))).not.toBeNull();
      expect(byLabel(hrEn["hr.downloadPayslip"]).length).toBeGreaterThan(0);
      expect(byLabel(hrEn["hr.selfServiceLink"]).length).toBeGreaterThan(0);
      expect(document.body.textContent).toContain(hrEn["hr.tab.payslips"]);
      expect(document.body.textContent).toContain(hrEn["hr.payslipsHint"]);
    },
    T
  );

  it(
    "shows payslip actions for a paid run",
    async () => {
      await openRunDetail("paid");
      expect(buttonByText(new RegExp(`^${hrEn["hr.emailPayslips"]}$`))).not.toBeNull();
      expect(byLabel(hrEn["hr.downloadPayslip"]).length).toBeGreaterThan(0);
      expect(byLabel(hrEn["hr.selfServiceLink"]).length).toBeGreaterThan(0);
    },
    T
  );

  it(
    "hides payslip actions for draft and calculated runs",
    async () => {
      for (const status of ["draft", "calculated"] as const) {
        await openRunDetail(status);
        expect(buttonByText(new RegExp(`^${hrEn["hr.back"]}$`)), status).not.toBeNull();
        expect(buttonByText(new RegExp(`^${hrEn["hr.emailPayslips"]}$`)), status).toBeNull();
        expect(byLabel(hrEn["hr.downloadPayslip"]), status).toHaveLength(0);
        expect(byLabel(hrEn["hr.selfServiceLink"]), status).toHaveLength(0);
        await unmountPage();
        resetHarness();
      }
    },
    T
  );
});

describe("T-880 Payroll page tabs", () => {
  it(
    "has no Payslips tab on the Payroll page",
    async () => {
      mockState.stubRunsTab = true;
      mockState.search = "";
      setFixtures(ownerAccess());
      const { default: Payroll } = await import("../../client/src/pages/Payroll");
      await renderPage(Payroll);
      await flush(5);

      expect(byTestId("payroll-tabs")).not.toBeNull();
      expect(byTestId("payroll-tab-payslips")).toBeNull();
      const visibleLabels = [...document.querySelectorAll('[role="tab"]')].map((el) =>
        (el.textContent ?? "").trim()
      );
      expect(visibleLabels).not.toContain(hrEn["hr.tab.payslips"]);

      const more = byTestId("scroll-tabs-more");
      expect(more).not.toBeNull();
      await act(async () => {
        more!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await flush(3);
      expect(byTestId("payroll-tab-settlement")).not.toBeNull();
      expect(byTestId("payroll-tab-payslips")).toBeNull();
      const menuLabels = [...document.querySelectorAll('[role="menuitem"]')].map((el) =>
        (el.textContent ?? "").trim()
      );
      expect(menuLabels).not.toContain(hrEn["hr.tab.payslips"]);
    },
    T
  );

  it(
    "selects the Runs tab when opened with ?tab=payslips",
    async () => {
      mockState.stubRunsTab = true;
      mockState.search = "?tab=payslips";
      setFixtures(ownerAccess());
      const { default: Payroll } = await import("../../client/src/pages/Payroll");
      await renderPage(Payroll);
      await flush(5);

      const runsTab = byTestId("payroll-tab-runs");
      expect(runsTab).not.toBeNull();
      expect(runsTab!.getAttribute("data-state")).toBe("active");
      expect(runsTab!.getAttribute("aria-selected")).toBe("true");
      expect(byTestId("stub-runs-tab")).not.toBeNull();
      expect(byTestId("payroll-tab-payslips")).toBeNull();
      expect(buttonByText(new RegExp(`^${hrEn["hr.emailPayslips"]}$`))).toBeNull();
    },
    T
  );
});
