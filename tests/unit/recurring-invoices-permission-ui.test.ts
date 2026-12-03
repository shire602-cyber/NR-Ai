// @vitest-environment jsdom
/**
 * T-317: the recurring invoices screen follows ledger.post. Renders the real page with the access
 * record the server returns and checks that an employee cannot add, edit, pause or delete a
 * template while a bookkeeper can (the server refuses the same writes with 403).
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

import { loadLocale } from "../../client/src/lib/i18n";
import { companyAccessQueryKey } from "../../client/src/lib/auth";
import RecurringInvoices from "../../client/src/pages/RecurringInvoices";

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

const template = {
  id: "t1",
  companyId: COMPANY,
  customerName: "Al Noor Trading",
  currency: "AED",
  frequency: "monthly",
  nextRunDate: "2026-12-01",
  linesJson: "[]",
  totalGenerated: 0,
  isActive: true,
};

async function render(role: CompanyRole, rows: unknown[] = [template]) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(companyAccessQueryKey(COMPANY), {
    role,
    permissions: permissionsForRole(role),
    grantableRoles: [],
    viaFirmAccess: false,
  });
  qc.setQueryData(["/api/companies", COMPANY, "recurring-invoices"], rows);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: qc }, createElement(RecurringInvoices))
    );
  });
}

const addButton = () =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    /new recurring invoice/i.test(b.textContent ?? "")
  )!;
const editButton = () => container.querySelector<HTMLButtonElement>("tbody button[aria-label]")!;
const menuTrigger = () =>
  container.querySelector<HTMLButtonElement>("tbody button[aria-haspopup='menu']")!;

async function openMenu() {
  await act(async () => {
    menuTrigger().dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
    );
  });
}
const menuItem = (re: RegExp) =>
  [...document.body.querySelectorAll<HTMLElement>("[role='menuitem']")].find((el) =>
    re.test(el.textContent ?? "")
  );

describe("T-317: recurring invoice controls follow ledger.post", () => {
  it("employee: add and edit are disabled with the permission tooltip", async () => {
    await render("employee");
    for (const el of [addButton(), editButton()]) {
      expect(el.disabled).toBe(true);
      expect(el.getAttribute("data-permission-denied")).toBe("true");
    }
  });

  it("employee: pause and delete are disabled", async () => {
    await render("employee");
    await openMenu();
    for (const re of [/pause/i, /delete/i]) {
      const item = menuItem(re);
      expect(item).toBeTruthy();
      expect(item!.getAttribute("aria-disabled")).toBe("true");
    }
  });

  it("employee: the empty state has no create call-to-action", async () => {
    await render("employee", []);
    expect(container.textContent).toMatch(/no recurring invoices yet/i);
    expect(container.querySelector(".overflow-hidden button")).toBeNull();
  });

  it("bookkeeper: the same controls are enabled", async () => {
    await render("bookkeeper");
    for (const el of [addButton(), editButton()]) {
      expect(el.disabled).toBe(false);
      expect(el.getAttribute("data-permission-denied")).toBeNull();
    }
    await openMenu();
    for (const re of [/pause/i, /delete/i]) {
      const item = menuItem(re);
      expect(item).toBeTruthy();
      expect(item!.getAttribute("aria-disabled")).toBeNull();
    }
  });
});
