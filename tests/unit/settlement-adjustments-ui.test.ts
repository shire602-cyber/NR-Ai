// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createContext, createElement, useContext } from "react";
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
// Radix Select needs pointer events jsdom lacks: swap in a plain click-to-pick version.
vi.mock("../../client/src/components/ui/select", () => {
  const Ctx = createContext<(v: string) => void>(() => {});
  const pass = ({ children }: { children?: unknown }) =>
    createElement("div", null, children as never);
  return {
    Select: ({
      onValueChange,
      children,
    }: {
      onValueChange?: (v: string) => void;
      children?: unknown;
    }) => createElement(Ctx.Provider, { value: onValueChange ?? (() => {}) }, children as never),
    SelectTrigger: pass,
    SelectValue: () => null,
    SelectContent: pass,
    SelectItem: ({ value, children }: { value: string; children?: unknown }) => {
      const pick = useContext(Ctx);
      return createElement(
        "button",
        { type: "button", "data-testid": `pick-${value}`, onClick: () => pick(value) },
        children as never
      );
    },
  };
});
import { loadNamespaces, useI18n } from "../../client/src/lib/i18n";
import { SettlementTab } from "../../client/src/pages/payroll/SettlementTab";
import { permissionsForRole } from "../../shared/permissions";

const C = "/api/companies/c1";
const tid = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
function setValue(el: HTMLInputElement, value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("settlement dialog adjustments (T-883 review)", () => {
  it("keeps non-zero adjustments open, shows other additions in the preview, resets on cancel", async () => {
    await loadNamespaces("en", ["common", "firm", "hr", "components", "serverErrors"]);
    useI18n.setState({ locale: "en" });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    apiRequest.mockResolvedValue({
      employeeName: "Emp One",
      completedYears: 3,
      trailingDays: 0,
      unpaidLeaveDays: 0,
      gratuityEligible: true,
      gratuity: "1000.00",
      gratuityCap: null,
      isCapped: false,
      provisionAccrued: "0.00",
      noticePay: "0.00",
      leaveEncashmentDays: 0,
      leaveEncashment: "0.00",
      otherAdditions: "250.00",
      deductions: "0.00",
      net: "1250.00",
    });
    const data: Record<string, unknown> = {
      [`${C}/payroll/settlements`]: [],
      [`${C}/employees`]: [{ id: "e1", full_name: "Emp One", status: "active" }],
      [`${C}/accounts`]: [],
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
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, {
          client,
          children: createElement(SettlementTab, { companyId: "c1" }),
        })
      );
    });
    await settle();
    await settle();

    await act(async () => tid("button-new-settlement")!.click());
    expect(tid("settlement-adjustments")!.getAttribute("data-state")).toBe("closed");

    await act(async () => tid("pick-e1")!.click());
    await setValue(document.getElementById("set-reason") as HTMLInputElement, "Resigned");
    await setValue(document.getElementById("set-otherAdditions") as HTMLInputElement, "250");

    // Non-zero adjustments cannot be collapsed out of sight.
    const adj = tid("settlement-adjustments")!;
    expect(adj.getAttribute("data-state")).toBe("open");
    await act(async () => (adj.querySelector("button") as HTMLButtonElement).click());
    expect(tid("settlement-adjustments")!.getAttribute("data-state")).toBe("open");

    const previewBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Preview"
    ) as HTMLButtonElement;
    await act(async () => previewBtn.click());
    await settle();
    const line = tid("settlement-preview-other-additions");
    expect(line).not.toBeNull();
    expect(line!.textContent).toContain("Other additions");

    // Cancel drops the draft: a reopened dialog starts clean.
    const cancel = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel"
    ) as HTMLButtonElement;
    await act(async () => cancel.click());
    await act(async () => tid("button-new-settlement")!.click());
    expect((document.getElementById("set-otherAdditions") as HTMLInputElement).value).toBe("0");
    expect((document.getElementById("set-reason") as HTMLInputElement).value).toBe("");
    expect(tid("settlement-preview")).toBeNull();
    expect(tid("settlement-adjustments")!.getAttribute("data-state")).toBe("closed");
    await act(async () => root.unmount());
  });
});
