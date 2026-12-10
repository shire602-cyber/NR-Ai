// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const apiRequestMock = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    companyId: "c1",
    company: { id: "c1" },
    companies: [],
    isLoading: false,
  }),
}));

vi.mock("../../client/src/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/queryClient")>();
  return {
    ...actual,
    apiRequest: apiRequestMock,
  };
});

import { loadNamespaces, useI18n } from "../../client/src/lib/i18n";
import { TrialReadOnlyContext } from "../../client/src/lib/trial-access";
import { LeaveTab } from "../../client/src/pages/payroll/LeaveTab";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";

const LEAVE_REQUESTS = [
  {
    id: "req-pending",
    employee_name: "Amina Hassan",
    leave_name_en: "Annual Leave",
    leave_name_ar: null,
    start_date: "2026-05-01",
    end_date: "2026-05-03",
    days: "3",
    status: "pending",
    is_paid: true,
  },
  {
    id: "req-approved",
    employee_name: "Omar Khalid",
    leave_name_en: "Annual Leave",
    leave_name_ar: null,
    start_date: "2026-05-10",
    end_date: "2026-05-11",
    days: "2",
    status: "approved",
    is_paid: true,
  },
];

async function withLeaveTab(
  role: CompanyRole,
  options: { readOnly?: boolean },
  run: (controls: {
    approve: HTMLButtonElement;
    reject: HTMLButtonElement;
    cancel: HTMLButtonElement;
  }) => Promise<void> | void
) {
  await loadNamespaces("en", ["common", "firm", "hr", "components"]);
  const prior = useI18n.getState().locale;
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const priorEnv = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  useI18n.setState({ locale: "en" });
  apiRequestMock.mockClear();

  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const path = queryKey.join("/");
          if (path.endsWith("/team/me")) {
            return {
              role,
              permissions: permissionsForRole(role),
              grantableRoles: [],
              viaFirmAccess: false,
            };
          }
          if (path.endsWith("/payroll/leave-requests")) return LEAVE_REQUESTS;
          if (path.endsWith("/employees")) return [];
          if (path.endsWith("/payroll/leave-types")) return [];
          return null;
        },
      },
    },
  });

  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);

  try {
    const tab = createElement(LeaveTab, { companyId: "c1" });
    const tree = options.readOnly
      ? createElement(TrialReadOnlyContext.Provider, { value: true, children: tab })
      : tab;

    await act(async () => {
      root.render(
        createElement(QueryClientProvider, {
          client,
          children: tree,
        })
      );
    });

    await vi.waitFor(() => {
      if (client.getQueryState(["/api/companies", "c1", "team", "me"])?.status !== "success") {
        throw new Error("access query not settled yet");
      }
      if (client.isFetching() > 0) {
        throw new Error("queries still fetching");
      }
      if (
        !node.querySelector('[data-testid="leave-approve-req-pending"]') ||
        !node.querySelector('[data-testid="leave-reject-req-pending"]') ||
        !node.querySelector('[data-testid="leave-cancel-req-approved"]')
      ) {
        throw new Error("leave action buttons not rendered yet");
      }
    });

    await act(async () => {
      await Promise.resolve();
    });

    const approve = node.querySelector<HTMLButtonElement>(
      '[data-testid="leave-approve-req-pending"]'
    )!;
    const reject = node.querySelector<HTMLButtonElement>(
      '[data-testid="leave-reject-req-pending"]'
    )!;
    const cancel = node.querySelector<HTMLButtonElement>(
      '[data-testid="leave-cancel-req-approved"]'
    )!;

    await run({ approve, reject, cancel });
  } finally {
    await act(async () => root.unmount());
    client.clear();
    node.remove();
    useI18n.setState({ locale: prior });
    env.IS_REACT_ACT_ENVIRONMENT = priorEnv;
  }
}

describe("leave tab decision permission gate", () => {
  it("disables approve, reject and cancel buttons for employee", async () => {
    await withLeaveTab("employee", {}, ({ approve, reject, cancel }) => {
      expect(approve.disabled).toBe(true);
      expect(reject.disabled).toBe(true);
      expect(cancel.disabled).toBe(true);
    });
  });

  it("disables approve, reject and cancel buttons for bookkeeper", async () => {
    await withLeaveTab("bookkeeper", {}, ({ approve, reject, cancel }) => {
      expect(approve.disabled).toBe(true);
      expect(reject.disabled).toBe(true);
      expect(cancel.disabled).toBe(true);
    });
  });

  it("enables approve and reject buttons for accountant (payroll.manage)", async () => {
    await withLeaveTab("accountant", {}, async ({ approve, reject }) => {
      expect(approve.disabled).toBe(false);
      expect(reject.disabled).toBe(false);
      await act(async () => approve.click());
      await vi.waitFor(() => {
        expect(apiRequestMock).toHaveBeenCalledWith(
          "POST",
          "/api/companies/c1/payroll/leave-requests/req-pending/decision",
          { decision: "approve" }
        );
      });
    });
  });

  it("enables approve and reject buttons for approver (payroll.approve)", async () => {
    await withLeaveTab("approver", {}, async ({ approve, reject }) => {
      expect(approve.disabled).toBe(false);
      expect(reject.disabled).toBe(false);
      await act(async () => approve.click());
      await vi.waitFor(() => {
        expect(apiRequestMock).toHaveBeenCalledWith(
          "POST",
          "/api/companies/c1/payroll/leave-requests/req-pending/decision",
          { decision: "approve" }
        );
      });
    });
  });

  it("enables approve button for owner", async () => {
    await withLeaveTab("owner", {}, async ({ approve }) => {
      expect(approve.disabled).toBe(false);
      await act(async () => approve.click());
      await vi.waitFor(() => {
        expect(apiRequestMock).toHaveBeenCalledWith(
          "POST",
          "/api/companies/c1/payroll/leave-requests/req-pending/decision",
          { decision: "approve" }
        );
      });
    });
  });

  it("disables approve button for owner when trial read-only mode is active", async () => {
    await withLeaveTab("owner", { readOnly: true }, ({ approve }) => {
      expect(approve.disabled).toBe(true);
    });
  });
});
