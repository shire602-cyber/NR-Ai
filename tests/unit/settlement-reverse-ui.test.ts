// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const apiRequest = vi.hoisted(() => vi.fn());
vi.mock("../../client/src/lib/queryClient", async (orig) => ({
  ...(await orig<typeof import("../../client/src/lib/queryClient")>()),
  apiRequest,
}));
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", company: { id: "c1" }, isLoading: false }),
}));
import { loadNamespaces, useI18n } from "../../client/src/lib/i18n";
import { SettlementTab } from "../../client/src/pages/payroll/SettlementTab";
import { permissionsForRole } from "../../shared/permissions";
import enHr from "../../client/src/locales/en/hr.json";
import arHr from "../../client/src/locales/ar/hr.json";

const C = "/api/companies/c1";
const row = (id: string, status: string) => ({
  id,
  employee_name: `Emp ${id}`,
  termination_date: "2026-11-01",
  gratuity_amount: "1000.00",
  net_amount: "1000.00",
  status,
});

async function mount(role: "owner" | "viewer", rows: ReturnType<typeof row>[]) {
  await loadNamespaces("en", ["common", "firm", "hr", "components", "serverErrors"]);
  useI18n.setState({ locale: "en" });
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const data: Record<string, unknown> = {
    [`${C}/payroll/settlements`]: rows,
    [`${C}/employees`]: [],
    [`${C}/accounts`]: [],
    [`${C}/team/me`]: {
      role,
      permissions: permissionsForRole(role),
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
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, {
        client,
        children: createElement(SettlementTab, { companyId: "c1" }),
      })
    );
  });
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(node.textContent).toContain("Emp");
  });
  return { root };
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const q = (id: string) => document.querySelector(`[data-testid="settlement-reverse-${id}"]`);

describe("settlement reverse button (T-491)", () => {
  it("shows only for posted/paid settlements, not reversed ones", async () => {
    const { root } = await mount("owner", [row("p1", "posted"), row("r1", "reversed")]);
    expect(q("p1")).not.toBeNull();
    expect(q("r1")).toBeNull();
    await act(async () => root.unmount());
  });

  it("is disabled for users without payroll.approve", async () => {
    const { root } = await mount("viewer", [row("p1", "posted")]);
    expect((q("p1") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => root.unmount());
  });

  it("requires a reason and sends it to the reverse route", async () => {
    apiRequest.mockResolvedValue({});
    const { root } = await mount("owner", [row("p1", "posted")]);
    await act(async () => (q("p1") as HTMLButtonElement).click());
    const confirm = () =>
      document.querySelector('[data-testid="reason-dialog-confirm"]') as HTMLButtonElement;
    expect(confirm().disabled).toBe(true);
    const input = document.querySelector(
      '[data-testid="reason-dialog-input"]'
    ) as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        "  Wrong employee  "
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(confirm().disabled).toBe(false);
    await act(async () => confirm().click());
    await settle();
    expect(apiRequest).toHaveBeenCalledWith("POST", `${C}/payroll/settlements/p1/reverse`, {
      reason: "Wrong employee",
    });
    await act(async () => root.unmount());
  });

  it("has English and Arabic copy", () => {
    for (const k of [
      "hr.reverseSettlement",
      "hr.settlementReversed",
      "hr.reverseSettlementReason",
      "hr.reverseSettlementHint",
    ]) {
      expect((enHr as Record<string, string>)[k]).toBeTruthy();
      expect((arHr as Record<string, string>)[k]).toBeTruthy();
    }
  });
});
