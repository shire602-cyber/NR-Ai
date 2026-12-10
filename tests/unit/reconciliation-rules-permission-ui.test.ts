// @vitest-environment jsdom
/**
 * T-300: the reconciliation rules screen follows ledger.post. Renders the real panel with the
 * access record the server returns and checks that an employee cannot add, edit, toggle or delete
 * a rule while a bookkeeper can (the server refuses the same writes with 403).
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY = "11111111-1111-4111-8111-111111111111";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: COMPANY, company: { id: COMPANY, name: "Co" } }),
}));
vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, getRequiredTier: () => "pro" }),
}));

import { loadLocale } from "../../client/src/lib/i18n";
import { companyAccessQueryKey } from "../../client/src/lib/auth";
import { ReconciliationRulesPanel } from "../../client/src/pages/ReconciliationRules";

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

const rule = {
  id: "r1",
  companyId: COMPANY,
  name: "Office rent",
  priority: 0,
  matchField: "description",
  matchType: "contains",
  matchValue: "RENT",
  accountId: null,
  vatTreatment: "none",
  requireReview: false,
  direction: "any",
  category: "Premises",
  memo: null,
  isActive: true,
  timesApplied: 2,
  createdAt: "2026-01-01",
};

async function render(role: CompanyRole, rules: unknown[] = [rule]) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(companyAccessQueryKey(COMPANY), {
    role,
    permissions: permissionsForRole(role),
    grantableRoles: [],
    viaFirmAccess: false,
  });
  const rulesKey = ["/api/companies", COMPANY, "reconciliation-rules"];
  qc.setQueryData(rulesKey, rules);
  qc.setQueryData([...rulesKey, "suggestions"], []);
  qc.setQueryData(["/api/companies", COMPANY, "accounts"], []);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: qc }, createElement(ReconciliationRulesPanel))
    );
  });
}

const addButton = () =>
  container.querySelector<HTMLButtonElement>("[data-testid='button-add-rule']")!;
const editButton = () => container.querySelector<HTMLButtonElement>("tbody button[aria-label]")!;
const toggle = () => container.querySelector<HTMLButtonElement>("tbody [role='switch']")!;
const autoMatch = () =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    /apply bank rules/i.test(b.textContent ?? "")
  )!;
const menuTrigger = () =>
  container.querySelector<HTMLButtonElement>("tbody button[aria-haspopup='menu']")!;

// The empty-state card body (the toolbar's own Add rule button sits outside it).
const emptyState = () => container.querySelector<HTMLElement>(".overflow-hidden")!;

async function openMenu() {
  await act(async () => {
    menuTrigger().dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
    );
  });
}
const deleteItem = () =>
  [...document.body.querySelectorAll<HTMLElement>("[role='menuitem']")].find((el) =>
    /delete rule/i.test(el.textContent ?? "")
  );

describe("T-300: reconciliation rule controls follow ledger.post", () => {
  it("employee: add, edit, toggle and auto-match are disabled with the permission tooltip", async () => {
    await render("employee");
    for (const el of [addButton(), editButton(), toggle(), autoMatch()]) {
      expect(el.disabled).toBe(true);
      expect(el.getAttribute("data-permission-denied")).toBe("true");
    }
    expect(addButton().title).toMatch(/role does not allow|permission/i);
  });

  it("employee: delete is disabled and explains why", async () => {
    await render("employee");
    await openMenu();
    const item = deleteItem();
    expect(item).toBeTruthy();
    expect(item!.getAttribute("aria-disabled")).toBe("true");
    expect(item!.getAttribute("data-permission-denied")).toBe("true");
    expect(item!.title).toMatch(/role does not allow|permission/i);
  });

  it("employee: the empty state renders without the create call-to-action", async () => {
    await render("employee", []);
    expect(emptyState().textContent).toMatch(/no rules yet/i);
    expect(emptyState().querySelector("button")).toBeNull();
  });

  it("bookkeeper: the same controls are enabled", async () => {
    await render("bookkeeper");
    for (const el of [addButton(), editButton(), toggle(), autoMatch()]) {
      expect(el.disabled).toBe(false);
      expect(el.getAttribute("data-permission-denied")).toBeNull();
    }
    await openMenu();
    const item = deleteItem();
    expect(item).toBeTruthy();
    expect(item!.getAttribute("aria-disabled")).toBeNull();
    expect(item!.getAttribute("data-permission-denied")).toBeNull();
  });

  it("bookkeeper: the empty state offers the create call-to-action", async () => {
    await render("bookkeeper", []);
    expect(emptyState().textContent).toMatch(/no rules yet/i);
    expect(emptyState().querySelector("button")?.textContent).toMatch(/add rule/i);
  });
});
