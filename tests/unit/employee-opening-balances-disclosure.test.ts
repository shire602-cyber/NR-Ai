// @vitest-environment jsdom
/**
 * T-813: the "Opening balances" disclosure on the employee edit form opens by itself when a
 * stored opening value exists (like "More details"), so an edit never hides the figure.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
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

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const EMP = "e0000000-0000-4000-8000-000000000813";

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
}, 120_000);
beforeEach(() => {
  resetHarness();
  useI18n.getState().setLocale("en");
});
afterEach(async () => {
  await unmountPage();
});

const employee = (extra: Record<string, unknown>) => ({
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
  ...extra,
});

async function openEdit(emp: Record<string, unknown>) {
  setFixtures({
    [`${C}/employees`]: [emp],
    [`${C}/accounts`]: [],
    [`${C}/team/me`]: {
      role: "accountant",
      permissions: permissionsForRole("accountant"),
      grantableRoles: [],
      viaFirmAccess: false,
    },
  });
  const { EmployeesTab } = await import("../../client/src/pages/payroll/EmployeesTab");
  await renderPage(EmployeesTab, { companyId: COMPANY_ID });
  await flush(5);
  const edit = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("data-testid")?.startsWith("employee-edit-") === true
  );
  await click(edit ?? null);
  await flush(3);
}

describe("T-813 employee opening balances disclosure", () => {
  it("opens without a click when a stored opening gratuity exists", async () => {
    await openEdit(
      employee({ opening_gratuity_provision: "12000", opening_gratuity_as_of: "2026-01-01" })
    );
    const disclosure = byTestId("employee-opening-balances");
    expect(disclosure, "disclosure must render on edit").not.toBeNull();
    expect(disclosure!.getAttribute("data-state")).toBe("open");
    expect(disclosure!.querySelector<HTMLInputElement>('input[value="12000"]')).not.toBeNull();
  });

  it("stays collapsed when no opening value is stored", async () => {
    await openEdit(employee({ opening_gratuity_provision: null, opening_gratuity_as_of: null }));
    expect(byTestId("employee-opening-balances")!.getAttribute("data-state")).toBe("closed");
  });
});
