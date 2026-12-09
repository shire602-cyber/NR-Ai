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
import { TrialReadOnlyContext } from "../../client/src/lib/trial-access";
import { LeaveTab } from "../../client/src/pages/payroll/LeaveTab";
import enHr from "../../client/src/locales/en/hr.json";

describe("leave tab in read-only (trial expired) mode", () => {
  it("lets the user open the request dialog but keeps submit disabled", async () => {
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
          queryFn: async ({ queryKey }) => {
            const path = queryKey.join("/");
            if (path.endsWith("/payroll/leave-requests")) return [];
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
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, {
            client,
            children: createElement(TrialReadOnlyContext.Provider, {
              value: true,
              children: createElement(LeaveTab, { companyId: "c1" }),
            }),
          })
        );
      });
      const open = await vi.waitFor(() => {
        const el = node.querySelector<HTMLButtonElement>(
          '[data-testid="button-new-leave-request"]'
        );
        if (!el) throw new Error("open button not rendered yet");
        return el;
      });
      expect(open.disabled).toBe(false);
      await act(async () => open.click());
      const dialog = document.body.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      const submit = Array.from(dialog!.querySelectorAll("button")).find(
        (b) => b.textContent === enHr["hr.requestLeave"]
      );
      expect(submit).toBeDefined();
      expect(submit!.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
      client.clear();
      node.remove();
      useI18n.setState({ locale: prior });
      env.IS_REACT_ACT_ENVIRONMENT = priorEnv;
    }
  });
});
