// @vitest-environment jsdom
/**
 * T-815: employee rows have a labelled Edit button and a More menu; Archive and Delete ask first.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  apiCalls,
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

async function mountRow(role = "accountant") {
  setFixtures({
    [`${C}/employees`]: [employee({})],
    [`${C}/accounts`]: [],
    [`${C}/team/me`]: {
      role,
      permissions: permissionsForRole(role as any),
      grantableRoles: [],
      viaFirmAccess: false,
    },
  });
  const { EmployeesTab } = await import("../../client/src/pages/payroll/EmployeesTab");
  await renderPage(EmployeesTab, { companyId: COMPANY_ID });
  await flush(5);
}

async function openItem(kind: string) {
  const trigger = byTestId(`employee-more-${EMP}`);
  expect(trigger, "More menu trigger").not.toBeNull();
  trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await flush(3);
  const item = document.querySelector(`[data-testid="employee-${kind}-${EMP}"]`);
  expect(item, kind).not.toBeNull();
  await click(item);
  await flush(3);
}

describe("T-815 employee row actions", () => {
  it("shows a labelled Edit button and asks before archiving", async () => {
    await mountRow();
    expect(byTestId(`employee-edit-${EMP}`)!.textContent).toContain("Edit");
    await openItem("archive");
    expect(byTestId("dialog-employee-confirm")).not.toBeNull();
    expect(apiCalls("POST").length).toBe(0);
    await click(byTestId("button-employee-confirm"));
    await flush(3);
    expect(apiCalls("POST").some((c) => c.url === `/api/employees/${EMP}/archive`)).toBe(true);
  });

  it("asks before deleting and cancel sends nothing", async () => {
    await mountRow();
    await openItem("delete");
    expect(byTestId("dialog-employee-confirm")).not.toBeNull();
    const cancel = buttonByText(/^Cancel$/, byTestId("dialog-employee-confirm")!);
    await click(cancel);
    await flush(3);
    expect(byTestId("dialog-employee-confirm")).toBeNull();
    expect(apiCalls("DELETE").length).toBe(0);
  });

  it("confirming a delete sends DELETE /api/employees/<id>", async () => {
    await mountRow();
    await openItem("delete");
    await click(byTestId("button-employee-confirm"));
    await flush(3);
    expect(apiCalls("DELETE").some((c) => c.url === `/api/employees/${EMP}`)).toBe(true);
  });

  it("disables the mobile row actions without payroll.manage", async () => {
    await mountRow("viewer");
    expect((byTestId(`mobile-employee-edit-${EMP}`) as HTMLButtonElement).disabled).toBe(true);
    const trigger = byTestId(`mobile-employee-more-${EMP}`);
    expect(trigger, "mobile More trigger").not.toBeNull();
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush(3);
    const del = document.querySelector(`[data-testid="mobile-employee-delete-${EMP}"]`);
    expect(del, "mobile delete item").not.toBeNull();
    expect(del!.getAttribute("aria-disabled")).toBe("true");
  });
});
