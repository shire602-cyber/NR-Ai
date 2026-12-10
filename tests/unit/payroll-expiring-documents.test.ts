// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    companyId: "c1",
    company: { id: "c1" },
    companies: [],
    isLoading: false,
  }),
}));
import { loadNamespaces, useI18n } from "../../client/src/lib/i18n";
import { EmployeesTab } from "../../client/src/pages/payroll/EmployeesTab";
import { WpsTab } from "../../client/src/pages/payroll/WpsTab";
import enHr from "../../client/src/locales/en/hr.json";

const P = "/api/companies/c1";
const FIXTURES: Record<string, unknown> = {
  "/employees": [],
  "/accounts": [],
  "/bank-accounts": [],
  "/payroll-runs": [],
  "/payroll/settings": {
    allowSingleOwnerApproval: false,
    adviserConfirmed: true,
    adviserConfirmedAt: null,
    adviserNote: null,
    legalParams: {
      pension: { AE: { employeeRate: "5", employerRate: "12.5", base: "gross", confirmed: true } },
      gratuity: { firstTierDaysPerYear: 21, laterTierDaysPerYear: 30, capMonthsOfBasic: 24 },
      overtime: { normalMultiplier: "1.25", nightOrRestDayMultiplier: "1.5" },
    },
  },
  "/payroll/wps-settings": {
    mohreEstablishmentId: null,
    wpsEmployerRoutingCode: null,
    wpsEmployerIban: null,
    wpsEmployerBankName: null,
    wpsAgentId: null,
  },
  "/team/me": { role: "owner", permissions: [], grantableRoles: [], viaFirmAccess: false },
};

async function render(
  Tab: typeof EmployeesTab,
  expiries: unknown,
  test: (n: HTMLElement) => Promise<void>
) {
  await loadNamespaces("en", ["common", "firm", "hr", "components"]);
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  useI18n.setState({ locale: "en" });
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const path = queryKey.join("/").slice(P.length);
          if (path === "/payroll/expiries") return expiries;
          const fx = FIXTURES[path];
          if (fx === undefined) throw new Error(`Unexpected request: ${path}`);
          return fx;
        },
      },
    },
  });
  client.setQueryData(["/api/companies", "c1", "billing", "subscription"], null);
  client.setQueryData(["/api/companies", "c1", "billing", "usage"], null);
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, {
          client,
          children: createElement(Tab, { companyId: "c1" }),
        })
      );
    });
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(node.textContent).not.toContain(enHr["hr.loading"]);
    });
    await test(node);
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
}

describe("T-879 payroll declutter", () => {
  it("shows the expiring documents banner with the count and expands the list", async () => {
    const rows = [
      { employeeName: "Samira", document: "passport", expiryDate: "2026-12-20", daysLeft: 11 },
      { employeeName: "Omar", document: "visa", expiryDate: "2026-12-30", daysLeft: 21 },
    ];
    await render(EmployeesTab, rows, async (node) => {
      const banner = node.querySelector('[data-testid="expiring-documents-banner"]');
      expect(banner?.textContent).toContain("Expiring documents (2)");
      expect(node.textContent).not.toContain("Samira");
      const button = node.querySelector<HTMLButtonElement>(
        '[data-testid="button-expiring-documents"]'
      );
      await act(async () => button?.click());
      expect(node.textContent).toContain("Samira");
      expect(node.textContent).toContain("Omar");
    });
  });

  it("renders no banner when nothing is expiring", async () => {
    await render(EmployeesTab, [], async (node) => {
      expect(node.querySelector('[data-testid="expiring-documents-banner"]')).toBeNull();
      expect(node.textContent).not.toContain("Expiring documents");
    });
  });

  it("keeps Payroll legal parameters beside WPS settings and drops the expiries card", async () => {
    await render(WpsTab as typeof EmployeesTab, [], async (node) => {
      expect(node.textContent).toContain(enHr["hr.legalTitle"]);
      expect(node.textContent).not.toContain("Document expiries");
      expect(node.querySelector('[data-testid="expiring-documents-banner"]')).toBeNull();
    });
  });
});
