// @vitest-environment jsdom
/**
 * T-342: the Payroll tab write buttons match the server's RBAC (payroll.routes.ts and
 * companyRolePolicy). Settlement and Pension writes need payroll.approve (the accountant holds
 * payroll.manage only); employee and payslip writes need payroll.manage (the approver holds
 * payroll.approve only). Renders the real tabs with the access record /team/me returns per role.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  buttonByText,
  byTestId,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  inputByLabel,
  pickOption,
  renderPage,
  resetHarness,
  setFixtures,
  setResponse,
  type,
  click,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";
import en from "../../client/src/locales/en/common.json";
import ar from "../../client/src/locales/ar/common.json";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const T = 120_000;
const EMP = "e0000000-0000-4000-8000-000000000342";
const SETTLEMENT = "s0000000-0000-4000-8000-000000000342";
const RUN = "r0000000-0000-4000-8000-000000000342";
const ITEM = "i0000000-0000-4000-8000-000000000342";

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
  useI18n.getState().setLocale("en");
});
afterEach(async () => {
  await unmountPage();
});

const employee = {
  id: EMP,
  employee_number: "E-1",
  full_name: "Sara Ali",
  full_name_ar: null,
  nationality: "AE",
  email: "sara@example.com",
  department: "Ops",
  salary_currency: "AED",
  basic_salary: "5000",
  housing_allowance: "0",
  transport_allowance: "0",
  other_allowance: "0",
  total_salary: "5000",
  status: "active",
  archived_at: null,
  termination_date: null,
};

const FIXTURES: Record<string, unknown> = {
  [`${C}/employees`]: [employee],
  [`${C}/accounts`]: [],
  [`${C}/payroll/settlements`]: [
    {
      id: SETTLEMENT,
      employee_name: "Sara Ali",
      termination_date: "2026-11-01",
      gratuity_amount: "1000",
      net_amount: "1000",
      status: "posted",
    },
  ],
  [`${C}/payroll/pension-liability`]: {
    funds: [{ fund: "gpssa", accrued: "500", paid: "0", outstanding: "500" }],
    totalOutstanding: "500",
  },
  [`${C}/payroll/pension-payments`]: [
    {
      id: "p0000000-0000-4000-8000-000000000342",
      fund: "gpssa",
      payment_date: "2026-11-05",
      amount: "100",
      reference: null,
      status: "posted",
      entry_number: "JE-1",
    },
  ],
  [`${C}/payroll-runs`]: [
    {
      id: RUN,
      period_month: 10,
      period_year: 2026,
      status: "approved",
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

const access = (role: CompanyRole) => ({
  [`${C}/team/me`]: {
    role,
    permissions: permissionsForRole(role),
    grantableRoles: [],
    viaFirmAccess: false,
  },
});

async function mount(role: CompanyRole, tab: string, locale: "en" | "ar" = "en") {
  setFixtures({ ...FIXTURES, ...access(role) });
  useI18n.getState().setLocale(locale);
  const mod = await import(`../../client/src/pages/payroll/${tab}.tsx`);
  await renderPage(mod[tab], { companyId: COMPANY_ID });
  await flush(5);
}

const isDisabled = (el: Element | null) => (el as HTMLButtonElement | null)?.disabled === true;
/** Radix menu items disable through aria-disabled, not the disabled property. */
const itemDisabled = (el: Element | null) => el?.getAttribute("aria-disabled") === "true";

/** Opens each visible row's More menu (keydown Enter in jsdom) and returns the item by test id prefix. */
async function menuItems(kind: "end" | "archive" | "delete") {
  const triggers = [...document.querySelectorAll<HTMLElement>('[data-testid^="employee-more-"]')];
  expect(triggers.length).toBeGreaterThan(0);
  const items: Element[] = [];
  for (const t of triggers) {
    t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush(3);
    const item = document.querySelector(`[data-testid^="employee-${kind}-"]`);
    expect(item, kind).not.toBeNull();
    items.push(item!);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush(2);
  }
  return items;
}

const byLabel = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].filter(
    (b) => b.getAttribute("aria-label") === label
  );

/** Disabled because of the role: carries the permission reason, not just a state. */
function expectDenied(el: Element | null, reason: string) {
  expect(el, "control must render").not.toBeNull();
  expect(isDisabled(el)).toBe(true);
  expect(el!.getAttribute("data-permission-denied")).toBe("true");
  expect(el!.getAttribute("title")).toBe(reason);
}
function expectAllowed(el: Element | null) {
  expect(el, "control must render").not.toBeNull();
  expect(isDisabled(el)).toBe(false);
  expect(el!.hasAttribute("data-permission-denied")).toBe(false);
}

async function previewSettlement() {
  setResponse(`${C}/payroll/settlements/preview`, {
    employeeName: "Sara Ali",
    completedYears: 1,
    trailingDays: 0,
    unpaidLeaveDays: 0,
    gratuityEligible: true,
    gratuity: "1000",
    gratuityCap: null,
    isCapped: false,
    provisionAccrued: "1000",
    noticePay: "0",
    leaveEncashmentDays: 0,
    leaveEncashment: "0",
    otherAdditions: "0",
    deductions: "0",
    net: "1000",
  });
  await click(byTestId("button-new-settlement"));
  await pickOption(document.querySelector('[role="combobox"]'), "Sara Ali");
  await type(inputByLabel(/^Reason/), "Resigned");
  await click(buttonByText(/^Preview$/));
}

describe("T-342 payroll tab gating", () => {
  it(
    "accountant: Settlement writes are disabled with the reason, Preview stays enabled",
    async () => {
      await mount("accountant", "SettlementTab");
      await previewSettlement();
      expectAllowed(buttonByText(/^Preview$/));
      expectDenied(buttonByText(/^Post settlement$/), en["common.noPermission"]);
      expectDenied(byTestId(`settlement-pay-${SETTLEMENT}`), en["common.noPermission"]);
    },
    T
  );

  it(
    "approver: Settlement writes are enabled",
    async () => {
      await mount("approver", "SettlementTab");
      await previewSettlement();
      expectAllowed(buttonByText(/^Post settlement$/));
      expectAllowed(byTestId(`settlement-pay-${SETTLEMENT}`));
    },
    T
  );

  it(
    "accountant: Pension writes are disabled with the reason",
    async () => {
      await mount("accountant", "PensionTab");
      expectDenied(byTestId("button-pay-pension-gpssa"), en["common.noPermission"]);
      expectDenied(buttonByText(/^Reverse$/), en["common.noPermission"]);
    },
    T
  );

  it(
    "approver: Pension writes are enabled",
    async () => {
      await mount("approver", "PensionTab");
      expectAllowed(byTestId("button-pay-pension-gpssa"));
      expectAllowed(buttonByText(/^Reverse$/));
    },
    T
  );

  it(
    "accountant: Employees writes are enabled",
    async () => {
      await mount("accountant", "EmployeesTab");
      expectAllowed(byTestId("button-add-employee"));
      const edits = [...document.querySelectorAll('[data-testid^="employee-edit-"]')];
      expect(edits.length).toBeGreaterThan(0);
      edits.forEach(expectAllowed);
      for (const kind of ["end", "archive", "delete"] as const) {
        for (const item of await menuItems(kind)) {
          expect(itemDisabled(item), kind).toBe(false);
          expect(item.hasAttribute("data-permission-denied"), kind).toBe(false);
        }
      }
    },
    T
  );

  it(
    "approver: Employees writes are disabled with the reason",
    async () => {
      await mount("approver", "EmployeesTab");
      expectDenied(byTestId("button-add-employee"), en["common.noPermission"]);
      const edits = [...document.querySelectorAll('[data-testid^="employee-edit-"]')];
      expect(edits.length).toBeGreaterThan(0);
      edits.forEach((b) => expectDenied(b, en["common.noPermission"]));
      for (const kind of ["end", "archive", "delete"] as const) {
        for (const item of await menuItems(kind)) {
          expect(itemDisabled(item), kind).toBe(true);
          expect(item.getAttribute("data-permission-denied"), kind).toBe("true");
          expect(item.getAttribute("title"), kind).toBe(en["common.noPermission"]);
        }
      }
    },
    T
  );

  it(
    "approver: Payslip email and self-service link are disabled; accountant keeps them",
    async () => {
      await mount("approver", "RunsTab");
      await click(byLabel("View")[0] ?? null);
      await flush(5);
      expectDenied(buttonByText(/^Email payslips$/), en["common.noPermission"]);
      expectDenied(byLabel("Self-service link")[0], en["common.noPermission"]);
      // The PDF download is a GET (reports-level read) and is not gated.
      expectAllowed(byLabel("Download payslip")[0] ?? null);
      await unmountPage();

      await mount("accountant", "RunsTab");
      await click(byLabel("View")[0] ?? null);
      await flush(5);
      expectAllowed(buttonByText(/^Email payslips$/));
      expectAllowed(byLabel("Self-service link")[0]);
    },
    T
  );

  it(
    "denied controls explain themselves in Arabic",
    async () => {
      const reason = ar["common.noPermission"];
      expect(reason).not.toBe(en["common.noPermission"]);

      await mount("accountant", "SettlementTab", "ar");
      expectDenied(byTestId(`settlement-pay-${SETTLEMENT}`), reason);
      await unmountPage();

      await mount("accountant", "PensionTab", "ar");
      expectDenied(byTestId("button-pay-pension-gpssa"), reason);
      await unmountPage();

      await mount("approver", "EmployeesTab", "ar");
      expectDenied(byTestId("button-add-employee"), reason);
    },
    T
  );
});
