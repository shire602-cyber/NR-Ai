// @vitest-environment jsdom
/**
 * SP-PAY08: the Add/Edit Employee dialog owns its form state, so typing does not re-render the
 * employee list, session keys reset cleanly across opens/cancels/switches, refetches and failed
 * saves keep typed input, and create/update request payloads stay byte-for-byte unchanged.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY,
  COMPANY_ID,
  apiCalls,
  buttonByText,
  byTestId,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  rerenderPage,
  resetHarness,
  setFixtures,
  setWorkspaceCompany,
  submit,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { permissionsForRole } from "../../shared/permissions";

const { statusBadgeSpy } = vi.hoisted(() => ({
  statusBadgeSpy: vi.fn(),
}));

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/pages/payroll/StatusBadge", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../client/src/pages/payroll/StatusBadge")>();
  return {
    ...actual,
    StatusBadge: (props: { status: string }) => {
      statusBadgeSpy(props);
      return actual.StatusBadge(props);
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OTHER_COMPANY_ID = "c0000000-0000-4000-8000-000000000002";
const C = `/api/companies/${COMPANY_ID}`;
const C2 = `/api/companies/${OTHER_COMPANY_ID}`;
const EMP_A = "e0000000-0000-4000-8000-000000000901";
const EMP_B = "e0000000-0000-4000-8000-000000000902";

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
  statusBadgeSpy.mockClear();
  useI18n.getState().setLocale("en");
});

afterEach(async () => {
  await unmountPage();
});

const employeeA = (extra: Record<string, unknown> = {}) => ({
  id: EMP_A,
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

const employeeB = (extra: Record<string, unknown> = {}) => ({
  id: EMP_B,
  employee_number: "E-2",
  full_name: "Omar Hassan",
  full_name_ar: null,
  nationality: "IN",
  email: "omar@example.com",
  department: "Finance",
  salary_currency: "AED",
  basic_salary: "8000",
  housing_allowance: "1000",
  transport_allowance: "500",
  other_allowance: "0",
  total_salary: "9500",
  status: "active",
  archived_at: null,
  termination_date: null,
  ...extra,
});

const accessFixture = {
  role: "accountant",
  permissions: permissionsForRole("accountant"),
  grantableRoles: [],
  viaFirmAccess: false,
};

function makeFixtures(rows = [employeeA(), employeeB()]) {
  return {
    [`${C}/employees`]: rows,
    [`${C}/accounts`]: [],
    [`${C}/team/me`]: accessFixture,
    [`${C2}/employees`]: [],
    [`${C2}/accounts`]: [],
    [`${C2}/team/me`]: accessFixture,
  };
}

const inputById = (id: string) => document.getElementById(id) as HTMLInputElement | null;

async function mountTab(rows = [employeeA(), employeeB()]) {
  setFixtures(makeFixtures(rows));
  const { EmployeesTab } = await import("../../client/src/pages/payroll/EmployeesTab");
  await renderPage(EmployeesTab, { companyId: COMPANY_ID });
  await flush(5);
  return EmployeesTab;
}

describe("SP-PAY08 employee dialog form state", () => {
  it("opening Edit on employee A shows A's values, cancel discards edits, and reopening A shows saved values", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    expect(byTestId("dialog-employee-form")).not.toBeNull();
    expect(inputById("emp-fullName")!.value).toBe("Sara Ali");
    expect(inputById("emp-email")!.value).toBe("sara@example.com");
    expect(inputById("emp-basicSalary")!.value).toBe("5000");

    await type(inputById("emp-fullName"), "Sara Unsaved Edit");
    expect(inputById("emp-fullName")!.value).toBe("Sara Unsaved Edit");

    const cancel = buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!);
    await click(cancel);
    expect(byTestId("dialog-employee-form")).toBeNull();

    await click(byTestId(`employee-edit-${EMP_A}`));
    expect(inputById("emp-fullName")!.value).toBe("Sara Ali");
  });

  it("editing employee A then opening Edit on employee B shows B's values, not A's typed text", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Temporary Sara Name");
    expect(inputById("emp-fullName")!.value).toBe("Temporary Sara Name");

    await click(buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!));
    await click(byTestId(`employee-edit-${EMP_B}`));

    expect(inputById("emp-fullName")!.value).toBe("Omar Hassan");
    expect(inputById("emp-email")!.value).toBe("omar@example.com");
    expect(inputById("emp-basicSalary")!.value).toBe("8000");
  });

  it("after a successful save and refetch, reopening the same employee shows the saved values", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Ali Saved");

    setFixtures(makeFixtures([employeeA({ full_name: "Sara Ali Saved" }), employeeB()]));
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await flush(5);

    expect(byTestId("dialog-employee-form")).toBeNull();

    await click(byTestId(`employee-edit-${EMP_A}`));
    expect(inputById("emp-fullName")!.value).toBe("Sara Ali Saved");
  });

  it("typing in the dialog does not re-render the employee list", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await flush(5);

    const rendersBefore = statusBadgeSpy.mock.calls.length;
    expect(rendersBefore).toBeGreaterThan(0);

    await type(inputById("emp-fullName"), "Sara Ali Typed");
    await type(inputById("emp-email"), "sara.typed@example.com");
    await flush(2);

    expect(inputById("emp-fullName")!.value).toBe("Sara Ali Typed");
    expect(inputById("emp-email")!.value).toBe("sara.typed@example.com");
    expect(statusBadgeSpy.mock.calls.length).toBe(rendersBefore);
  });

  it("a refetch while the dialog is open keeps the typed text", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara In Progress");

    setFixtures(makeFixtures([employeeA({ full_name: "Sara Server Refetched" }), employeeB()]));
    const { queryClient } = await import("../../client/src/lib/queryClient");
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: [`${C}/employees`] });
    });
    await flush(5);

    expect(document.body.textContent).toContain("Sara Server Refetched");
    expect(inputById("emp-fullName")!.value).toBe("Sara In Progress");
  });

  it("a failed save returning a field error keeps the dialog open and preserves the typed text", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Draft Name");
    await type(inputById("emp-iban"), "BAD-IBAN");

    const { apiRequest, ApiError } = await import("../../client/src/lib/queryClient");
    const errBody = {
      code: "VALIDATION_ERROR",
      fields: { iban: ["IBAN check digits are invalid"] },
    };
    const err = new ApiError("Validation failed", 400, errBody);
    Object.assign(err, { status: 400, body: errBody });
    vi.mocked(apiRequest).mockRejectedValueOnce(err);

    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await flush(5);

    expect(byTestId("dialog-employee-form")).not.toBeNull();
    expect(inputById("emp-fullName")!.value).toBe("Sara Draft Name");
    expect(inputById("emp-iban")!.value).toBe("BAD-IBAN");
    expect(document.getElementById("emp-iban-error")?.textContent).toContain(
      "IBAN check digits are invalid"
    );
  });

  it("Add starts empty even after editing another employee", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Edited Sara");
    await click(buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!));

    await click(byTestId("button-add-employee"));
    expect(byTestId("dialog-employee-form")).not.toBeNull();
    expect(inputById("emp-fullName")!.value).toBe("");
    expect(inputById("emp-email")!.value).toBe("");
    expect(inputById("emp-basicSalary")!.value).toBe("");
    expect(inputById("emp-salaryCurrency")!.value).toBe("AED");
  });

  it("request body omits blank fields on create (POST) and keeps empty strings on update (PATCH)", async () => {
    await mountTab();

    await click(byTestId("button-add-employee"));
    await type(inputById("emp-fullName"), "Nadia Zayed");
    await type(inputById("emp-basicSalary"), "6500");
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await flush(5);

    const postCall = apiCalls("POST").find((c) => c.url === `${C}/employees`);
    expect(postCall).toBeDefined();
    expect(postCall!.body).toEqual({
      fullName: "Nadia Zayed",
      salaryCurrency: "AED",
      basicSalary: "6500",
    });

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Ali Updated");
    await type(inputById("emp-email"), "");
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await flush(5);

    const patchCall = apiCalls("PATCH").find((c) => c.url === `/api/employees/${EMP_A}`);
    expect(patchCall).toBeDefined();
    expect(patchCall!.body).toEqual({
      contractType: "",
      pensionScheme: "",
      fullName: "Sara Ali Updated",
      fullNameAr: "",
      employeeNumber: "E-1",
      nationality: "AE",
      email: "",
      emiratesId: "",
      emiratesIdExpiry: "",
      passportNumber: "",
      passportExpiry: "",
      visaNumber: "",
      visaExpiry: "",
      laborCardNumber: "",
      laborCardExpiry: "",
      molPersonId: "",
      bankName: "",
      iban: "",
      routingCode: "",
      department: "Ops",
      designation: "",
      joinDate: "",
      contractStart: "",
      contractEnd: "",
      salaryCurrency: "AED",
      basicSalary: "5000",
      housingAllowance: "0",
      transportAllowance: "0",
      otherAllowance: "0",
      openingGratuityProvision: "",
      openingGratuityAsOf: "",
    });
  });

  it("switching companyId closes and clears the open dialog", async () => {
    const EmployeesTab = await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Unsaved Company 1");
    expect(byTestId("dialog-employee-form")).not.toBeNull();

    setWorkspaceCompany({ ...COMPANY, id: OTHER_COMPANY_ID });
    await rerenderPage(EmployeesTab, { companyId: OTHER_COMPANY_ID });
    await flush(5);

    expect(byTestId("dialog-employee-form")).toBeNull();

    await click(byTestId("button-add-employee"));
    expect(inputById("emp-fullName")!.value).toBe("");
  });
});
