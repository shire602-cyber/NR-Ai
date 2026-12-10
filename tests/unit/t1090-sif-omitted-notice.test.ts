// @vitest-environment jsdom
/**
 * T-1090: employees paid exactly zero are left out of the WPS SIF; the run detail shows them
 * persistently (not in a toast), and the issues panel lists them when the run is not ready.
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
vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, canWrite: () => true, trial: null }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;
const RUN = "r0000000-0000-4000-8000-000000001090";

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
  (URL as any).createObjectURL ??= () => "blob:x";
  (URL as any).revokeObjectURL ??= () => {};
}, 120_000);

const fetchUrls: string[] = [];
beforeEach(() => {
  resetHarness();
  fetchUrls.length = 0;
  useI18n.getState().setLocale("en");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      fetchUrls.push(String(url));
      return new Response("a,b\r\n", { status: 200, headers: { "Content-Type": "text/csv" } });
    })
  );
});
afterEach(async () => {
  await unmountPage();
  vi.unstubAllGlobals();
});

const item = {
  id: "i1",
  employee_id: "e-1",
  employee_name: "Paid Person",
  employee_number: "1",
  basic_salary: "5000",
  housing_allowance: "0",
  transport_allowance: "0",
  other_allowance: "0",
  overtime: "0",
  overtime_hours: "0",
  deductions: "0",
  pension_employee: "0",
  pension_employer: "0",
  pension_fund: null,
  gratuity_accrual: "0",
  unpaid_leave_days: "0",
  paid_leave_days: "0",
  unpaid_leave_deduction: "0",
  net_salary: "5000",
  salary_currency: "AED",
  status: "approved",
};

async function openRun(prevalidation: unknown) {
  setFixtures({
    [`${C}/employees`]: [],
    [`${C}/accounts`]: [],
    [`${C}/team/me`]: {
      role: "owner",
      permissions: permissionsForRole("owner"),
      grantableRoles: [],
      viaFirmAccess: false,
    },
    [`${C}/payroll-runs`]: [
      {
        id: RUN,
        period_month: 10,
        period_year: 2026,
        status: "approved",
        total_net: "5000",
        employee_count: 2,
        total_pension_employee: "0",
        total_pension_employer: "0",
      },
    ],
    [`/api/payroll-runs/${RUN}/items`]: [item],
    [`/api/payroll-runs/${RUN}/sif-prevalidation`]: prevalidation,
  });
  const { RunsTab } = await import("../../client/src/pages/payroll/RunsTab");
  await renderPage(RunsTab, { companyId: COMPANY_ID });
  await flush(5);
  const view = [...document.querySelectorAll<HTMLElement>("button")].find(
    (b) => b.getAttribute("aria-label") === "View" || b.getAttribute("aria-label") === "عرض"
  );
  expect(view, "view button").toBeTruthy();
  await click(view!);
  await flush(5);
}

const omitted = [{ employeeId: "e-2", employeeName: "Zara Zero" }];

describe("T-1090 employees left out of the SIF", () => {
  it("shows them on the run detail, in English", async () => {
    await openRun({ ready: true, issues: [], omitted });
    const notice = byTestId("sif-omitted-notice");
    expect(notice, "notice").toBeTruthy();
    expect(notice!.textContent).toContain("Employees left out of the SIF");
    expect(notice!.textContent).toContain("Zara Zero");
    expect(notice!.textContent).toContain("WPS agent");
  });

  it("shows them on the run detail, in Arabic", async () => {
    await loadLocale("ar");
    useI18n.getState().setLocale("ar");
    await openRun({ ready: true, issues: [], omitted });
    const notice = byTestId("sif-omitted-notice");
    expect(notice, "notice").toBeTruthy();
    expect(notice!.textContent).toContain("غير مدرجين في ملف معلومات الرواتب");
    expect(notice!.textContent).toContain("Zara Zero");
  });

  it("shows nothing when nobody is left out", async () => {
    await openRun({ ready: true, issues: [], omitted: [] });
    expect(byTestId("sif-omitted-notice")).toBeNull();
  });

  it("lists them in the issues panel when the run is not ready", async () => {
    await openRun({
      ready: false,
      issues: [
        {
          scope: "employee",
          employeeId: "e-1",
          employeeName: "Paid Person",
          field: "iban",
          message: "IBAN is blank",
        },
      ],
      omitted,
    });
    const download = [...document.querySelectorAll("button")].find((b) =>
      /download sif/i.test(b.textContent ?? "")
    );
    expect(download, "download button").toBeTruthy();
    await click(download!);
    await flush(30);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("IBAN is blank");
    expect(dialog.querySelector('[data-testid="sif-omitted-notice"]')?.textContent).toContain(
      "Zara Zero"
    );
  });
});
