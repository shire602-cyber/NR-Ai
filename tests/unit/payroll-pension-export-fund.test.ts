// @vitest-environment jsdom
/**
 * T-984: the pension export on payroll run detail requests the fund(s) the run actually uses.
 * An ADPF-only run used to get the GPSSA file (header only); now it gets fund=adpf, and a fund
 * with no contribution rows gets no button.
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
const RUN = "r0000000-0000-4000-8000-000000000984";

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

const item = (id: string, fund: string | null, ee: string, er: string, resolved?: string) => ({
  id,
  employee_id: `e-${id}`,
  employee_name: `Emp ${id}`,
  employee_number: id,
  basic_salary: "5000",
  housing_allowance: "0",
  transport_allowance: "0",
  other_allowance: "0",
  overtime: "0",
  overtime_hours: "0",
  deductions: "0",
  pension_employee: ee,
  pension_employer: er,
  pension_fund: fund,
  pension_fund_resolved: resolved ?? fund,
  gratuity_accrual: "0",
  unpaid_leave_days: "0",
  paid_leave_days: "0",
  unpaid_leave_deduction: "0",
  net_salary: "5000",
  salary_currency: "AED",
  status: "calculated",
});

async function openRun(items: unknown[]) {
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
        employee_count: items.length,
        total_pension_employee: "100",
        total_pension_employer: "125",
      },
    ],
    [`/api/payroll-runs/${RUN}/items`]: items,
  });
  const { RunsTab } = await import("../../client/src/pages/payroll/RunsTab");
  await renderPage(RunsTab, { companyId: COMPANY_ID });
  await flush(5);
  const view = [...document.querySelectorAll<HTMLElement>("button")].find(
    (b) => b.getAttribute("aria-label") === "View"
  );
  expect(view, "view button").toBeTruthy();
  await click(view!);
  await flush(5);
}

describe("T-984 pension export fund", () => {
  it("an ADPF-only run requests fund=adpf and offers no GPSSA export", async () => {
    await openRun([item("1", "adpf", "100", "125")]);
    expect(byTestId("button-pension-export-gpssa")).toBeNull();
    await click(byTestId("button-pension-export-adpf")!);
    await flush(3);
    expect(fetchUrls).toHaveLength(1);
    expect(fetchUrls[0]).toContain(`/api/payroll-runs/${RUN}/gpssa-export?fund=adpf`);
  });

  it("a GPSSA-only run requests fund=gpssa and offers no ADPF export", async () => {
    await openRun([item("1", "gpssa", "100", "125")]);
    expect(byTestId("button-pension-export-adpf")).toBeNull();
    await click(byTestId("button-pension-export-gpssa")!);
    await flush(3);
    expect(fetchUrls).toHaveLength(1);
    expect(fetchUrls[0]).toContain(`/api/payroll-runs/${RUN}/gpssa-export?fund=gpssa`);
  });

  it("a mixed run offers one button per fund; a zero-contribution ADPF item adds none", async () => {
    await openRun([
      item("1", "gpssa", "100", "125"),
      item("2", "adpf", "50", "60"),
      item("3", "adpf", "0", "0"),
    ]);
    await click(byTestId("button-pension-export-gpssa")!);
    await click(byTestId("button-pension-export-adpf")!);
    await flush(3);
    expect(fetchUrls).toHaveLength(2);
    expect(fetchUrls[0]).toContain("gpssa-export?fund=gpssa");
    expect(fetchUrls[1]).toContain("gpssa-export?fund=adpf");
  });

  it("a null recorded fund resolved to ADPF by the server shows only the ADPF button", async () => {
    await openRun([item("1", null, "100", "125", "adpf")]);
    expect(byTestId("button-pension-export-gpssa")).toBeNull();
    await click(byTestId("button-pension-export-adpf")!);
    await flush(3);
    expect(fetchUrls).toHaveLength(1);
    expect(fetchUrls[0]).toContain("gpssa-export?fund=adpf");
  });

  it("no pension contributions means no export button", async () => {
    await openRun([item("1", "adpf", "0", "0")]);
    expect(byTestId("button-pension-export-gpssa")).toBeNull();
    expect(byTestId("button-pension-export-adpf")).toBeNull();
  });
});
