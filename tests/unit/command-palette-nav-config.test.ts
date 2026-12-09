// @vitest-environment jsdom
/**
 * T-863: the command palette reads the same nav config as the sidebar. Rendered in jsdom for a
 * customer and an admin: Go-to equals the visible nav items, Settings equals SETTINGS_NAV minus
 * the disabled routes, and the quick actions carry no duplicate or retired links.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = vi.hoisted(() => ({
  current: { isAdmin: false, userType: "customer", disabledFeatures: [] } as Record<
    string,
    unknown
  >,
}));

vi.mock("@/hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ data: user.current }),
}));
vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ isFirmContext: false, company: { addressCountry: "AE" } }),
}));
vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: undefined }),
}));

import { loadLocale } from "../../client/src/lib/i18n";
import { routeIsDisabled } from "../../client/src/hooks/useDisabledFeatures";
import {
  ADMIN_GROUP,
  CUSTOMER_GROUPS,
  NRA_GROUP,
  SETTINGS_GROUP,
  type NavGroup,
} from "../../client/src/components/layout/nav-config";
import { hideDisabledGroups } from "../../client/src/components/layout/useNavGroups";
import { SETTINGS_NAV } from "../../client/src/components/layout/settings-nav";
import { CommandPalette } from "../../client/src/components/CommandPalette";

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => undefined;
});
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  localStorage.clear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

/** Hrefs a sidebar would show for these groups (Dashboard is always shown). */
function visibleNavHrefs(groups: NavGroup[]): string[] {
  const hrefs = new Set<string>(["/dashboard"]);
  for (const g of groups) {
    if (g.key === "settings") continue;
    if (g.url) hrefs.add(g.url);
    for (const i of g.items) hrefs.add(i.url);
  }
  return [...hrefs];
}

/** Open the palette (empty query) and return every item by group, as [id, href]. */
async function renderPalette(currentUser: Record<string, unknown>) {
  user.current = currentUser;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(CommandPalette, { open: true, onOpenChange: () => undefined })
      )
    );
  });
  const items = [...document.body.querySelectorAll<HTMLElement>('[data-testid^="command-item-"]')];
  const ids = items.map((el) => el.getAttribute("data-testid")!.replace("command-item-", ""));
  return { ids, body: document.body };
}

/** The palette ids -> hrefs come from `navItemId`; recover the href from the id. */
function goToIds(ids: string[]) {
  return ids.filter((id) => id.startsWith("nav-"));
}
function expectedGoToIds(hrefs: string[]) {
  return hrefs.map((h) =>
    h === "/dashboard" ? "nav-dashboard" : `nav-${h.slice(1).replace(/\//g, "-")}`
  );
}

describe("command palette reads the nav config (T-863)", () => {
  for (const [label, currentUser, groups] of [
    [
      "customer",
      { isAdmin: false, userType: "customer", disabledFeatures: [] },
      [...CUSTOMER_GROUPS, SETTINGS_GROUP],
    ],
    [
      "admin",
      { isAdmin: true, userType: "customer", disabledFeatures: [] },
      [...CUSTOMER_GROUPS, NRA_GROUP, ADMIN_GROUP, SETTINGS_GROUP],
    ],
  ] as const) {
    it(`${label}: Go-to items equal the visible nav items, with no duplicates`, async () => {
      const { ids } = await renderPalette(currentUser);
      const goTo = goToIds(ids);
      expect(new Set(goTo).size).toBe(goTo.length);
      expect([...goTo].sort()).toEqual(expectedGoToIds(visibleNavHrefs([...groups])).sort());
    });
  }

  it("admin sees the admin group and a customer does not", async () => {
    const { ids } = await renderPalette({ isAdmin: false, userType: "customer" });
    expect(ids.some((id) => id.startsWith("nav-admin-"))).toBe(false);
    act(() => root.unmount());
    root = createRoot(container);
    const admin = await renderPalette({ isAdmin: true, userType: "customer" });
    expect(admin.ids).toContain("nav-admin-users");
  });

  it("Settings items equal SETTINGS_NAV minus the disabled routes", async () => {
    const { ids } = await renderPalette({ isAdmin: false, userType: "customer" });
    expect(ids.filter((id) => id.startsWith("settings-")).sort()).toEqual(
      SETTINGS_NAV.map((i) => `settings-${i.key}`).sort()
    );
  });

  it("hides disabled features from Go-to and Settings, as the sidebar does", async () => {
    const disabledFeatures = ["inventory", "payroll", "einvoicing"];
    const disabledSettings = SETTINGS_NAV.filter((i) => routeIsDisabled(i.href, disabledFeatures));
    const nav = hideDisabledGroups([...CUSTOMER_GROUPS], disabledFeatures);
    const { ids } = await renderPalette({ isAdmin: false, userType: "customer", disabledFeatures });
    expect([...goToIds(ids)].sort()).toEqual(expectedGoToIds(visibleNavHrefs(nav)).sort());
    expect(ids.filter((id) => id.startsWith("settings-")).sort()).toEqual(
      SETTINGS_NAV.filter((i) => !disabledSettings.includes(i))
        .map((i) => `settings-${i.key}`)
        .sort()
    );
  });

  it("quick actions have unique hrefs and the retired /ai?tab=chat link is gone", async () => {
    const { ids, body } = await renderPalette({ isAdmin: false, userType: "customer" });
    const actions = ids.filter((id) => id.startsWith("action-"));
    expect(actions.length).toBeGreaterThan(0);
    expect(new Set(actions).size).toBe(actions.length);
    // Hrefs are not in the DOM; the source list is the one place they are declared.
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("client/src/components/CommandPalette.tsx", "utf8");
    const actionBlock = src.slice(src.indexOf("const quickActions"), src.indexOf("const allItems"));
    const hrefs = [...actionBlock.matchAll(/href: "([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs.length).toBe(actions.length);
    expect(new Set(hrefs).size).toBe(hrefs.length);
    expect(src).not.toContain("/ai?tab=chat");
    expect(body.innerHTML).not.toContain("/ai?tab=chat");
  });
});
