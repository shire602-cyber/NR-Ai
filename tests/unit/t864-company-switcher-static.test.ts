// @vitest-environment jsdom
/**
 * T-864: with one company, or inside a firm client file, the sidebar shows the company name as
 * static text (FirmContextBanner's "Back to firm" is the only firm exit); "New company" lives in
 * the account menu for owners only.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({ firm: false, userType: "customer" }));
const two = [
  { id: "c1", name: "Demo Trading LLC" },
  { id: "c2", name: "Second Company LLC" },
];

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ company: two[0] }),
}));
vi.mock("../../client/src/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ isFirmContext: state.firm, clearActiveClientCompany: vi.fn() }),
}));
vi.mock("../../client/src/hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ data: { id: "u1", userType: state.userType } }),
}));

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await loadLocale("en");
});
beforeEach(() => {
  state.firm = false;
  state.userType = "customer";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

async function render(companies: typeof two, el: "switcher" | "menu") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(["/api/companies"], companies);
  const { CompanySwitcher } = await import("../../client/src/components/CompanySwitcher");
  const { AccountMenu } = await import("../../client/src/components/layout/AccountMenu");
  const { TooltipProvider } = await import("../../client/src/components/ui/tooltip");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          TooltipProvider,
          null,
          createElement(el === "menu" ? AccountMenu : CompanySwitcher)
        )
      )
    );
  });
}

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`);

describe("T-864 company switcher", () => {
  it("two companies outside a firm file: dropdown", async () => {
    await render(two, "switcher");
    expect(q("button-company-switcher")).not.toBeNull();
  });

  it("two companies inside a firm client file: static name, no dropdown", async () => {
    state.firm = true;
    await render(two, "switcher");
    expect(q("button-company-switcher")).toBeNull();
    expect(q("text-active-company-sidebar")).not.toBeNull();
  });

  it.each([
    ["customer", true],
    ["admin", false],
  ])("account menu New company for %s: %s", async (userType, shown) => {
    state.userType = userType;
    await render(two, "menu");
    const trigger = q("button-profile") as HTMLElement;
    await act(async () => {
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })
      );
    });
    const item = document.querySelector('[data-testid="menu-account-new-company"]');
    expect(item !== null).toBe(shown);
    if (shown) expect(item!.textContent).toBe("New company");
  });
});
