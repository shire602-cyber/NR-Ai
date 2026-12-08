// @vitest-environment jsdom
/**
 * Arabic runtime gate: the active company name is user data, so every element that holds it
 * (static sidebar/compact labels, the switcher trigger and its list items) carries translate="no".
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const one = [{ id: "c1", name: "Demo Trading LLC", companyType: "client" }];
const many = [
  { id: "c1", name: "Demo Trading LLC", companyType: "client" },
  { id: "c2", name: "Second Company LLC", companyType: "client" },
];
let list = one;

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ company: list[0] }),
}));
vi.mock("../../client/src/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ isFirmContext: false, clearActiveClientCompany: vi.fn() }),
}));
vi.mock("../../client/src/hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ data: { id: "u1", userType: "customer" } }),
}));

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await loadLocale("en");
});
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

async function renderSwitcher(
  variant: "sidebar" | "compact",
  companies: typeof one,
  allowCreate: boolean
) {
  list = companies;
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(["/api/companies"], companies);
  const { CompanySwitcher } = await import("../../client/src/components/CompanySwitcher");
  const { TooltipProvider } = await import("../../client/src/components/ui/tooltip");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          TooltipProvider,
          null,
          createElement(CompanySwitcher, { variant, allowCreate })
        )
      )
    );
  });
}

function nameElements(scope: ParentNode, name: string): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>("span, div, p")).filter(
    (el) => el.children.length === 0 && el.textContent === name
  );
}

describe("company switcher marks the company name translate=no", () => {
  it.each(["sidebar", "compact"] as const)("single company, %s variant", async (variant) => {
    await renderSwitcher(variant, one, false);
    const els = nameElements(container, "Demo Trading LLC");
    expect(els.length).toBeGreaterThan(0);
    for (const el of els) expect(el.closest('[translate="no"]')).not.toBeNull();
  });

  it("switcher trigger and list items", async () => {
    await renderSwitcher("sidebar", many, false);
    const triggerNames = nameElements(container, "Demo Trading LLC");
    expect(triggerNames.length).toBeGreaterThan(0);
    for (const el of triggerNames) expect(el.closest('[translate="no"]')).not.toBeNull();

    const trigger = container.querySelector(
      '[data-testid="button-company-switcher"]'
    ) as HTMLElement;
    await act(async () => {
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })
      );
    });
    const item = document.querySelector('[data-testid="company-switcher-item-c2"]') as HTMLElement;
    expect(item).not.toBeNull();
    for (const el of nameElements(item, "Second Company LLC")) {
      expect(el.closest('[translate="no"]')).not.toBeNull();
    }
    expect(nameElements(item, "Second Company LLC").length).toBe(1);
  });
});
