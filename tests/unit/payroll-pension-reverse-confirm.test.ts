// @vitest-environment jsdom
/**
 * T-816: reversing a pension payment is gated by a confirmation dialog; the second table has a
 * "Payment history" heading; the Payslips "Emailed" value goes through formatDate.
 */
import { createElement } from "react";
import { act } from "react-dom/test-utils";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  apiCalls,
  byTestId,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  buttonByText,
  renderPage,
  rerenderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";
import { formatDate } from "../../client/src/lib/format-date";
import { TrialReadOnlyContext } from "../../client/src/lib/trial-access";
import { companyAccessQueryKey } from "../../client/src/lib/auth";
import { permissionsForRole } from "../../shared/permissions";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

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
});

afterEach(async () => {
  await unmountPage();
  resetHarness();
});

describe("pension payment reverse confirmation", () => {
  it("opens a dialog, calls the API only after confirm, and shows the history heading", async () => {
    setFixtures({
      [`/api/companies/${COMPANY_ID}/payroll/pension-liability`]: {
        funds: [{ fund: "gpssa", accrued: "1500.00", paid: "0.00", outstanding: "1500.00" }],
        totalOutstanding: "1500.00",
      },
      [`/api/companies/${COMPANY_ID}/payroll/pension-payments`]: [
        {
          id: "pp-1",
          fund: "gpssa",
          payment_date: "2026-11-10",
          amount: "500.00",
          reference: "REF1",
          status: "posted",
          entry_number: "JE-1",
        },
      ],
      [`/api/companies/${COMPANY_ID}/accounts`]: [],
    });
    const { PensionTab } = await import("../../client/src/pages/payroll/PensionTab");
    await renderPage(PensionTab, { companyId: COMPANY_ID });
    await flush();
    expect(document.body.textContent).toContain("Payment history");

    await click(byTestId("button-reverse-pension-pp-1"));
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(apiCalls("POST")).toHaveLength(0);

    await click(byTestId("button-confirm-reverse-pension"));
    await flush();
    const posts = apiCalls("POST").filter((c) => c.url.endsWith("/pension-payments/pp-1/reverse"));
    expect(posts).toHaveLength(1);
  });
});

async function openReverseDialog() {
  setFixtures({
    [`/api/companies/${COMPANY_ID}/payroll/pension-liability`]: {
      funds: [{ fund: "gpssa", accrued: "1500.00", paid: "0.00", outstanding: "1500.00" }],
      totalOutstanding: "1500.00",
    },
    [`/api/companies/${COMPANY_ID}/payroll/pension-payments`]: [
      {
        id: "pp-1",
        fund: "gpssa",
        payment_date: "2026-11-10",
        amount: "500.00",
        reference: "REF1",
        status: "posted",
        entry_number: "JE-1",
      },
    ],
    [`/api/companies/${COMPANY_ID}/accounts`]: [],
  });
  let readOnly = false;
  const { PensionTab } = await import("../../client/src/pages/payroll/PensionTab");
  const Wrapper = (props: { companyId: string }) =>
    createElement(
      TrialReadOnlyContext.Provider,
      { value: readOnly },
      createElement(PensionTab, props)
    );
  await renderPage(Wrapper, { companyId: COMPANY_ID });
  await flush();
  await click(byTestId("button-reverse-pension-pp-1"));
  await flush();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  return {
    setReadOnly: async (v: boolean) => {
      readOnly = v;
      await rerenderPage(Wrapper, { companyId: COMPANY_ID });
    },
  };
}

describe("pension payment reverse dialog details", () => {
  it("shows the payment's fund, date, amount and reference", async () => {
    await openReverseDialog();
    const dialog = document.querySelector('[role="dialog"]')!;
    const text = dialog.textContent ?? "";
    expect(text).toContain("GPSSA");
    expect(text).toContain(formatDate("2026-11-10", "en"));
    expect(text).toContain("500.00");
    expect(text).toContain("REF1");
  });

  it("Cancel closes the dialog and sends no POST", async () => {
    await openReverseDialog();
    await click(buttonByText(/^Cancel$/, document.querySelector('[role="dialog"]')!));
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(apiCalls("POST")).toHaveLength(0);
  });

  it("disables Confirm in a read-only trial", async () => {
    const { setReadOnly } = await openReverseDialog();
    expect((byTestId("button-confirm-reverse-pension") as HTMLButtonElement).disabled).toBe(false);
    await setReadOnly(true);
    await flush();
    const confirm = byTestId("button-confirm-reverse-pension") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await click(confirm);
    expect(apiCalls("POST")).toHaveLength(0);
  });

  it("disables Confirm without payroll.approve", async () => {
    await openReverseDialog();
    const { queryClient } = (await import("../../client/src/lib/queryClient")) as any;
    await act(async () => {
      queryClient.setQueryData(companyAccessQueryKey(COMPANY_ID), {
        role: "viewer",
        permissions: permissionsForRole("viewer"),
        grantableRoles: [],
        viaFirmAccess: false,
      });
    });
    await flush();
    const confirm = byTestId("button-confirm-reverse-pension") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await click(confirm);
    expect(apiCalls("POST")).toHaveLength(0);
  });
});

describe("payslips emailed date", () => {
  it("formats payslip_emailed_at with formatDate", async () => {
    const run = {
      id: "run-1",
      period_year: 2026,
      period_month: 10,
      status: "approved",
      wps_status: "not_submitted",
      total_net: "100.00",
      employee_count: 1,
    };
    setFixtures({
      [`/api/companies/${COMPANY_ID}/payroll-runs`]: [run],
      ["/api/payroll-runs/run-1/items"]: [],
      ["/api/payroll-runs/run-1/payslips"]: [
        {
          id: "l1",
          employee_name: "Sara",
          email: "s@x.ae",
          net_salary: "100.00",
          payslip_emailed_at: "2026-11-10T08:30:00.000Z",
        },
      ],
    });
    const { RunsTab } = await import("../../client/src/pages/payroll/RunsTab");
    await renderPage(RunsTab, { companyId: COMPANY_ID });
    await flush();
    await click(document.querySelector('button[aria-label="View"]'));
    await flush();
    const text = document.body.textContent ?? "";
    expect(text).toContain(formatDate("2026-11-10T08:30:00.000Z", "en"));
    expect(text.includes("2026-11-10T08:30")).toBe(false);
  });
});
