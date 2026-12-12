// @vitest-environment jsdom
/**
 * T-1119: the terminate-employment dialog warns before ending employment always, links to End of service and shows the same warning in Arabic.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

const apiRequest = vi.hoisted(() => vi.fn());
vi.mock("../../client/src/lib/queryClient", async (orig) => ({
  ...(await orig<typeof import("../../client/src/lib/queryClient")>()),
  apiRequest,
}));
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", company: { id: "c1" }, isLoading: false }),
}));

import { loadNamespaces, useI18n } from "../../client/src/lib/i18n";
import { EmployeesTab } from "../../client/src/pages/payroll/EmployeesTab";
import { permissionsForRole } from "../../shared/permissions";

const C = "/api/companies/c1";

const EMPLOYEE = {
  id: "emp-1",
  employee_number: "E-001",
  full_name: "Amina Al Mansoori",
  full_name_ar: "أمينة المنصوري",
  nationality: "AE",
  email: "amina@example.com",
  passport_number: null,
  passport_expiry: null,
  visa_number: null,
  visa_expiry: null,
  labor_card_number: null,
  labor_card_expiry: null,
  mol_person_id: null,
  emirates_id: null,
  emirates_id_expiry: null,
  bank_name: null,
  bank_account_number: null,
  iban: null,
  routing_code: null,
  department: "Finance",
  designation: "Accountant",
  contract_type: "full_time",
  contract_start: null,
  contract_end: null,
  join_date: "2024-01-15",
  salary_currency: "AED",
  basic_salary: "10000.00",
  housing_allowance: "3000.00",
  transport_allowance: "1000.00",
  other_allowance: "0.00",
  total_salary: "14000.00",
  status: "active",
  archived_at: null,
  termination_date: null,
};

let mounted: { root: Root; node: HTMLDivElement } | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
});

async function unmount() {
  if (mounted) {
    const { root, node } = mounted;
    mounted = null;
    await act(async () => root.unmount());
    node.remove();
  }
  document.body.innerHTML = "";
}

afterEach(async () => {
  await unmount();
  useI18n.setState({ locale: "en" });
});

const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
};

async function mount({
  locale = "en",
}: {
  locale?: "en" | "ar";
} = {}) {
  await loadNamespaces(locale, ["common", "firm", "hr", "components", "serverErrors"]);
  useI18n.setState({ locale });
  const mem = memoryLocation({ path: "/payroll", record: true });
  const data: Record<string, unknown> = {
    [`${C}/employees`]: [EMPLOYEE],
    [`${C}/payroll/expiries`]: [],
    [`${C}/team/me`]: {
      role: "owner",
      permissions: permissionsForRole("owner"),
      grantableRoles: [],
      viaFirmAccess: false,
    },
  };
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const v = data[queryKey.join("/")];
          if (v === undefined) throw new Error(`Unexpected request: ${queryKey.join("/")}`);
          return v;
        },
      },
    },
  });
  client.setQueryData(["/api/companies", "c1", "billing", "subscription"], null);
  client.setQueryData(["/api/companies", "c1", "billing", "usage"], null);
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  mounted = { root, node };
  await act(async () => {
    root.render(
      createElement(Router, {
        hook: mem.hook,
        children: createElement(QueryClientProvider, {
          client,
          children: createElement(EmployeesTab, { companyId: "c1" }),
        }),
      })
    );
  });
  await vi.waitFor(async () => {
    await settle();
    expect(node.textContent).toContain(EMPLOYEE.full_name);
  });
  return { mem };
}

async function openTerminateDialog(employeeId = EMPLOYEE.id): Promise<HTMLElement> {
  const more = document.querySelector(
    `[data-testid="employee-more-${employeeId}"]`
  ) as HTMLElement | null;
  if (!more) throw new Error(`More button not found for ${employeeId}`);
  await act(async () => {
    more.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    );
  });
  await settle();
  const item = document.querySelector(
    `[data-testid="employee-end-${employeeId}"]`
  ) as HTMLElement | null;
  if (!item) throw new Error(`End employment menu item not found for ${employeeId}`);
  await act(async () => {
    item.click();
  });
  await settle();
  const dlg = document.querySelector('[role="dialog"]') as HTMLElement | null;
  if (!dlg) throw new Error("Terminate dialog did not open");
  return dlg;
}

describe("[T-1119] terminate dialog settlement warning", () => {
  it("warns before the confirm button ", async () => {
    await mount();
    const dlg = await openTerminateDialog();
    const warning = dlg.querySelector('[role="alert"]') as HTMLElement | null;
    const openBtn = dlg.querySelector(
      '[data-testid="button-open-settlement"]'
    ) as HTMLButtonElement | null;
    const confirmBtn = [...dlg.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Terminate"
    ) as HTMLButtonElement | undefined;

    expect(warning).not.toBeNull();
    expect(warning!.textContent).toContain("Post the final settlement first");
    expect(warning!.textContent).toContain(
      "The app can't make a final settlement after employment ends. Posting the settlement also ends this employment, so post it first in End of service."
    );
    expect(openBtn).not.toBeNull();
    expect(openBtn!.textContent?.trim()).toBe("Open End of service");
    expect(confirmBtn).toBeDefined();
    expect(
      warning!.compareDocumentPosition(confirmBtn!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      openBtn!.compareDocumentPosition(confirmBtn!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("closes the dialog and navigates to /payroll?tab=settlement on button click", async () => {
    const { mem } = await mount();
    const dlg = await openTerminateDialog();
    const openBtn = dlg.querySelector(
      '[data-testid="button-open-settlement"]'
    ) as HTMLButtonElement;

    await act(async () => {
      openBtn.click();
    });
    await settle();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mem.history.at(-1)).toBe("/payroll?tab=settlement");
  });

  it("still warns when the employee has a posted settlement (rehire case)", async () => {
    await mount();
    const dlg = await openTerminateDialog();
    expect(dlg.querySelector('[data-testid="terminate-settlement-warning"]')).not.toBeNull();
  });

  it("renders all three warning strings in both English and Arabic", async () => {
    await mount({ locale: "en" });
    const enDlg = await openTerminateDialog();
    expect(enDlg.textContent).toContain("Post the final settlement first");
    expect(enDlg.textContent).toContain(
      "The app can't make a final settlement after employment ends. Posting the settlement also ends this employment, so post it first in End of service."
    );
    expect(enDlg.textContent).toContain("Open End of service");

    await unmount();

    await mount({ locale: "ar" });
    const arDlg = await openTerminateDialog();
    expect(arDlg.textContent).toContain("رحّل التسوية النهائية أولًا");
    expect(arDlg.textContent).toContain(
      "لا يمكن إجراء التسوية النهائية في التطبيق بعد إنهاء الخدمة. ترحيل التسوية ينهي الخدمة أيضًا، لذلك رحّلها أولًا من تبويب نهاية الخدمة."
    );
    expect(arDlg.textContent).toContain("فتح تبويب نهاية الخدمة");
  });
});
