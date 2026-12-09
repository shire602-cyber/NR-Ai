// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactElement } from "react";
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
import { TrialReadOnlyContext } from "../../client/src/lib/trial-access";
import { LeaveTab } from "../../client/src/pages/payroll/LeaveTab";
import { PensionTab } from "../../client/src/pages/payroll/PensionTab";
import { SettlementTab } from "../../client/src/pages/payroll/SettlementTab";
import enHr from "../../client/src/locales/en/hr.json";

async function withMountedTab(
  element: ReactElement,
  fixtures: (path: string) => unknown,
  readOnly: boolean,
  run: (node: HTMLDivElement) => Promise<void>
) {
  await loadNamespaces("en", ["common", "firm", "hr", "components"]);
  const prior = useI18n.getState().locale;
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const priorEnv = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  useI18n.setState({ locale: "en" });

  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => fixtures(queryKey.join("/")),
      },
    },
  });
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);

  try {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, {
          client,
          children: createElement(TrialReadOnlyContext.Provider, {
            value: readOnly,
            children: element,
          }),
        })
      );
    });
    await run(node);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    node.remove();
    useI18n.setState({ locale: prior });
    env.IS_REACT_ACT_ENVIRONMENT = priorEnv;
  }
}

describe("payroll mobile card labels and leave action test ids", () => {
  it("labels the net amount on SettlementTab mobile cards", async () => {
    await withMountedTab(
      createElement(SettlementTab, { companyId: "c1" }),
      (path) => {
        if (path.endsWith("/payroll/settlements")) {
          return [
            {
              id: "set-1",
              employee_name: "Nadia Hassan",
              termination_date: "2026-06-30",
              gratuity_amount: "12000.00",
              net_amount: "15500.00",
              status: "posted",
            },
          ];
        }
        if (path.endsWith("/employees") || path.endsWith("/accounts")) return [];
        return null;
      },
      false,
      async (node) => {
        const list = await vi.waitFor(() => {
          const el = node.querySelector('[data-testid="mobile-settlement-list"]');
          if (!el) throw new Error("mobile settlement list not rendered yet");
          return el;
        });
        expect(list.textContent).toContain(enHr["hr.net"]);
      }
    );
  });

  it("labels the payment amount on PensionTab mobile payment cards", async () => {
    await withMountedTab(
      createElement(PensionTab, { companyId: "c1" }),
      (path) => {
        if (path.endsWith("/payroll/pension-liability")) {
          return {
            funds: [
              {
                fund: "gpssa",
                accrued: "5000.00",
                paid: "2000.00",
                outstanding: "3000.00",
              },
            ],
            totalOutstanding: "3000.00",
          };
        }
        if (path.endsWith("/payroll/pension-payments")) {
          return [
            {
              id: "pp-1",
              fund: "gpssa",
              payment_date: "2026-06-15",
              amount: "2000.00",
              reference: "GPSSA-001",
              status: "posted",
              entry_number: "JE-001",
            },
          ];
        }
        if (path.endsWith("/accounts")) return [];
        return null;
      },
      false,
      async (node) => {
        const list = await vi.waitFor(() => {
          const el = node.querySelector('[data-testid="mobile-pension-payment-list"]');
          if (!el) throw new Error("mobile pension payment list not rendered yet");
          return el;
        });
        expect(list.textContent).toContain(enHr["hr.pension.amount"]);
      }
    );
  });

  it("renders mobile leave action test ids and disables them in read-only mode", async () => {
    const leaveFixtures = (path: string) => {
      if (path.endsWith("/payroll/leave-requests")) {
        return [
          {
            id: "lr-1",
            employee_name: "Omar Khalid",
            leave_name_en: "Annual Leave",
            leave_name_ar: null,
            start_date: "2026-07-01",
            end_date: "2026-07-05",
            days: "5",
            status: "pending",
            is_paid: true,
          },
          {
            id: "lr-2",
            employee_name: "Sara Ali",
            leave_name_en: "Sick Leave",
            leave_name_ar: null,
            start_date: "2026-07-10",
            end_date: "2026-07-12",
            days: "3",
            status: "approved",
            is_paid: true,
          },
        ];
      }
      if (path.endsWith("/employees") || path.endsWith("/payroll/leave-types")) return [];
      return null;
    };

    await withMountedTab(
      createElement(LeaveTab, { companyId: "c1" }),
      leaveFixtures,
      false,
      async (node) => {
        const approve = await vi.waitFor(() => {
          const el = node.querySelector<HTMLButtonElement>(
            '[data-testid="mobile-leave-approve-lr-1"]'
          );
          if (!el) throw new Error("mobile approve button not rendered yet");
          return el;
        });
        const reject = node.querySelector<HTMLButtonElement>(
          '[data-testid="mobile-leave-reject-lr-1"]'
        );
        const cancel = node.querySelector<HTMLButtonElement>(
          '[data-testid="mobile-leave-cancel-lr-2"]'
        );
        expect(approve.disabled).toBe(false);
        expect(reject).not.toBeNull();
        expect(reject!.disabled).toBe(false);
        expect(cancel).not.toBeNull();
        expect(cancel!.disabled).toBe(false);
      }
    );

    await withMountedTab(
      createElement(LeaveTab, { companyId: "c1" }),
      leaveFixtures,
      true,
      async (node) => {
        const approve = await vi.waitFor(() => {
          const el = node.querySelector<HTMLButtonElement>(
            '[data-testid="mobile-leave-approve-lr-1"]'
          );
          if (!el) throw new Error("mobile approve button not rendered yet");
          return el;
        });
        const reject = node.querySelector<HTMLButtonElement>(
          '[data-testid="mobile-leave-reject-lr-1"]'
        );
        const cancel = node.querySelector<HTMLButtonElement>(
          '[data-testid="mobile-leave-cancel-lr-2"]'
        );
        expect(approve.disabled).toBe(true);
        expect(reject).not.toBeNull();
        expect(reject!.disabled).toBe(true);
        expect(cancel).not.toBeNull();
        expect(cancel!.disabled).toBe(true);
      }
    );
  });
});
