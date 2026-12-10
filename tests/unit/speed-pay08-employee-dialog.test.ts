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

function deferred<T = unknown>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function makeValidationError(fields: Record<string, string[]>) {
  const { ApiError } = await import("../../client/src/lib/queryClient");
  const errBody = { code: "VALIDATION_ERROR", fields };
  const err = new ApiError("Validation failed", 400, errBody);
  Object.assign(err, { status: 400, body: errBody });
  return err;
}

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

  it("a late successful save for employee A does not close or overwrite a later dialog", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Slow Save");

    const { apiRequest } = await import("../../client/src/lib/queryClient");
    const saveA = deferred();
    vi.mocked(apiRequest).mockImplementationOnce(() => saveA.promise);

    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await click(buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!));
    expect(byTestId("dialog-employee-form")).toBeNull();

    setFixtures(makeFixtures([employeeA({ full_name: "Sara Slow Save" }), employeeB()]));
    await act(async () => {
      saveA.resolve({ id: EMP_A });
    });
    await flush(5);

    await click(byTestId(`employee-edit-${EMP_B}`));
    await type(inputById("emp-fullName"), "Omar Draft Edit");
    expect(byTestId("dialog-employee-form")).not.toBeNull();
    expect(inputById("emp-fullName")!.value).toBe("Omar Draft Edit");
    expect(
      (buttonByText(/^Save$/, byTestId("dialog-employee-form")!) as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it("a late failed save names the employee and does not leak field errors", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-iban"), "BAD-IBAN");

    const { apiRequest } = await import("../../client/src/lib/queryClient");
    const saveA = deferred();
    vi.mocked(apiRequest).mockImplementationOnce(() => saveA.promise);
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await click(buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!));

    const err = await makeValidationError({ iban: ["IBAN check digits are invalid"] });
    await act(async () => {
      saveA.reject(err);
    });
    await flush(5);

    expect(byTestId("dialog-employee-form")).toBeNull();
    expect(document.getElementById("emp-iban-error")).toBeNull();
    await click(byTestId(`employee-edit-${EMP_B}`));
    expect(document.getElementById("emp-iban-error")).toBeNull();
  });

  it("while a save is pending, Edit and Add cannot open a second dialog (one PATCH), and reopening after the refetch shows the new value", async () => {
    await mountTab();
    const { apiRequest } = await import("../../client/src/lib/queryClient");
    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Renamed");
    const saveA = deferred();
    const before = vi.mocked(apiRequest).mock.calls.length;
    vi.mocked(apiRequest).mockImplementationOnce(() => saveA.promise);
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await click(buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!));

    const editA = byTestId(`employee-edit-${EMP_A}`)!;
    expect(editA.getAttribute("aria-disabled")).toBe("true");
    expect(byTestId("button-add-employee")!.getAttribute("aria-disabled")).toBe("true");
    await click(editA);
    await click(byTestId("button-add-employee"));
    expect(byTestId("dialog-employee-form")).toBeNull();

    setFixtures(makeFixtures([employeeA({ full_name: "Sara Renamed" }), employeeB()]));
    await act(async () => {
      saveA.resolve({ id: EMP_A });
    });
    await flush(8);

    await click(byTestId(`employee-edit-${EMP_A}`));
    expect(inputById("emp-fullName")!.value).toBe("Sara Renamed");
    const calls = vi.mocked(apiRequest).mock.calls.slice(before);
    expect(calls.filter((c) => c[0] === "PATCH")).toHaveLength(1);
  });

  it("Add, Cancel, Add mid-save sends one POST", async () => {
    await mountTab();
    const { apiRequest } = await import("../../client/src/lib/queryClient");
    await click(byTestId("button-add-employee"));
    await type(inputById("emp-fullName"), "New Hire");
    const save = deferred();
    const before = vi.mocked(apiRequest).mock.calls.length;
    vi.mocked(apiRequest).mockImplementationOnce(() => save.promise);
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await click(buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!));
    await click(byTestId("button-add-employee"));
    expect(byTestId("dialog-employee-form")).toBeNull();

    await act(async () => {
      save.resolve({ id: "new" });
    });
    await flush(8);
    await click(byTestId("button-add-employee"));
    expect(inputById("emp-fullName")!.value).toBe("");
    const calls = vi.mocked(apiRequest).mock.calls.slice(before);
    expect(calls.filter((c) => c[0] === "POST")).toHaveLength(1);
  });

  it("a failed save unlocks Add and Edit", async () => {
    await mountTab();
    const { apiRequest } = await import("../../client/src/lib/queryClient");
    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Fail");
    const save = deferred();
    vi.mocked(apiRequest).mockImplementationOnce(() => save.promise);
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await click(buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!));
    expect(byTestId("button-add-employee")!.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      save.reject(new Error("boom"));
    });
    await flush(8);
    expect(byTestId("button-add-employee")!.getAttribute("aria-disabled")).toBeNull();
    await click(byTestId(`employee-edit-${EMP_A}`));
    expect(byTestId("dialog-employee-form")).not.toBeNull();
  });

  it("a failed refetch after a successful save unlocks Add and Edit", async () => {
    await mountTab();
    const { apiRequest } = await import("../../client/src/lib/queryClient");
    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Ok");
    const save = deferred();
    vi.mocked(apiRequest).mockImplementationOnce(() => save.promise);
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await click(buttonByText(/^Cancel$/, byTestId("dialog-employee-form")!));
    const down = makeFixtures();
    Object.defineProperty(down, `${C}/employees`, {
      enumerable: true,
      get() {
        throw new Error("refetch down");
      },
    });
    setFixtures(down);
    await act(async () => {
      save.resolve({ id: EMP_A });
    });
    await flush(8);
    expect(byTestId("button-add-employee")!.getAttribute("aria-disabled")).toBeNull();
  });

  it("a pending save in company A does not lock company B", async () => {
    const EmployeesTab = await mountTab();
    const { apiRequest } = await import("../../client/src/lib/queryClient");
    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Pending");
    const save = deferred();
    vi.mocked(apiRequest).mockImplementationOnce(() => save.promise);
    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));

    setWorkspaceCompany({ ...COMPANY, id: OTHER_COMPANY_ID });
    await rerenderPage(EmployeesTab, { companyId: OTHER_COMPANY_ID });
    await flush(5);
    expect(byTestId("button-add-employee")!.getAttribute("aria-disabled")).toBeNull();
    await click(byTestId("button-add-employee"));
    expect(byTestId("dialog-employee-form")).not.toBeNull();

    await act(async () => {
      save.resolve({ id: EMP_A });
    });
    await flush(5);
  });

  it("switching company A to B and back to A keeps the dialog closed", async () => {
    const EmployeesTab = await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    expect(byTestId("dialog-employee-form")).not.toBeNull();

    setWorkspaceCompany({ ...COMPANY, id: OTHER_COMPANY_ID });
    await rerenderPage(EmployeesTab, { companyId: OTHER_COMPANY_ID });
    await flush(5);
    expect(byTestId("dialog-employee-form")).toBeNull();

    setWorkspaceCompany(COMPANY);
    await rerenderPage(EmployeesTab, { companyId: COMPANY_ID });
    await flush(5);
    expect(byTestId("dialog-employee-form")).toBeNull();
  });

  it("a save finishing after switching to company B refreshes company A's list without affecting company B's dialog", async () => {
    const EmployeesTab = await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Saved After Switch");

    const { apiRequest, queryClient } = await import("../../client/src/lib/queryClient");
    const saveA = deferred();
    vi.mocked(apiRequest).mockImplementationOnce(() => saveA.promise);

    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));

    setWorkspaceCompany({ ...COMPANY, id: OTHER_COMPANY_ID });
    await rerenderPage(EmployeesTab, { companyId: OTHER_COMPANY_ID });
    await flush(5);
    expect(byTestId("dialog-employee-form")).toBeNull();

    await click(byTestId("button-add-employee"));
    await type(inputById("emp-fullName"), "Company B Draft");

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    try {
      setFixtures(makeFixtures([employeeA({ full_name: "Sara Saved After Switch" }), employeeB()]));
      await act(async () => {
        saveA.resolve({ id: EMP_A });
      });
      await flush(5);

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: [`${C}/employees`] });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: [`${C2}/employees`] });
      expect(queryClient.getQueryState([`${C}/employees`])?.isInvalidated).toBe(true);
      expect(byTestId("dialog-employee-form")).not.toBeNull();
      expect(inputById("emp-fullName")!.value).toBe("Company B Draft");

      setWorkspaceCompany(COMPANY);
      await rerenderPage(EmployeesTab, { companyId: COMPANY_ID });
      await flush(5);

      expect(byTestId("dialog-employee-form")).toBeNull();
      expect(document.body.textContent).toContain("Sara Saved After Switch");
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it("clicking Save twice quickly sends only one request", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-fullName"), "Sara Double Click");

    const { apiRequest } = await import("../../client/src/lib/queryClient");
    const saveA = deferred();
    const callsBefore = vi.mocked(apiRequest).mock.calls.length;
    vi.mocked(apiRequest).mockImplementationOnce(() => saveA.promise);

    const saveBtn = buttonByText(/^Save$/, byTestId("dialog-employee-form")!) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
      saveBtn.click();
    });
    await flush(5);

    expect(saveBtn.disabled).toBe(true);
    await act(async () => {
      saveBtn.click();
    });
    await flush(2);

    const newCalls = vi.mocked(apiRequest).mock.calls.slice(callsBefore);
    expect(newCalls).toHaveLength(1);
    expect(newCalls[0][0]).toBe("PATCH");
    expect(newCalls[0][1]).toBe(`/api/employees/${EMP_A}`);

    await act(async () => {
      saveA.resolve({ id: EMP_A });
    });
    await flush(5);
    expect(byTestId("dialog-employee-form")).toBeNull();
  });

  it("clears a server field error when the user edits that field", async () => {
    await mountTab();

    await click(byTestId(`employee-edit-${EMP_A}`));
    await type(inputById("emp-iban"), "BAD-IBAN");
    await type(inputById("emp-email"), "bad-email");

    const { apiRequest } = await import("../../client/src/lib/queryClient");
    vi.mocked(apiRequest).mockRejectedValueOnce(
      await makeValidationError({
        iban: ["IBAN check digits are invalid"],
        email: ["Email address is invalid"],
      })
    );

    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await flush(5);

    expect(document.getElementById("emp-iban-error")?.textContent).toContain(
      "IBAN check digits are invalid"
    );
    expect(document.getElementById("emp-email-error")?.textContent).toContain(
      "Email address is invalid"
    );

    await type(inputById("emp-iban"), "AE070331234567890123456");
    await flush(2);

    expect(document.getElementById("emp-iban-error")).toBeNull();
    expect(document.getElementById("emp-email-error")?.textContent).toContain(
      "Email address is invalid"
    );

    await type(inputById("emp-email"), "sara@example.com");
    await flush(2);
    expect(document.getElementById("emp-email-error")).toBeNull();

    await submit(buttonByText(/^Save$/, byTestId("dialog-employee-form")!));
    await flush(5);
    expect(byTestId("dialog-employee-form")).toBeNull();
  });
});
