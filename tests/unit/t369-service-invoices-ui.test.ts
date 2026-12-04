// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buttonByText, flushUntil, renderPage, unmountPage } from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import PracticeWorkspace from "../../client/src/pages/firm/PracticeWorkspace";
import copy from "../../client/src/locales/en/firm.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const client = { id: "client-1", name: "Northwind" };
const defaults = queryClient.getDefaultOptions();
let permissions: string[] = [];
let role = "viewer";
const invoice = (id: string, status: string) => ({
  id,
  companyId: client.id,
  invoiceNumber: `SI-${id}`,
  dueDate: "2026-12-31T00:00:00.000Z",
  total: 1050,
  status,
});
const invoices = ["draft", "sent", "overdue", "paid", "void"].map((s) => invoice(s, s));
const pageText = () => document.body.textContent ?? "";
const rowButtons = (status: string) =>
  [...document.querySelectorAll(`[data-testid="service-invoice-${status}"] button`)].map(
    (b) => b.textContent
  );
const rowText = (status: string) =>
  document.querySelector(`[data-testid="service-invoice-${status}"]`)?.textContent ?? "";

beforeAll(async () => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  permissions = [];
  role = "viewer";
  queryClient.setDefaultOptions({
    ...defaults,
    queries: {
      ...defaults.queries,
      retry: false,
      queryFn: async ({ queryKey: [path] }) => {
        if (path === "/api/firm/context") {
          return { membership: { firm: { name: "Example Firm" }, role, permissions } };
        }
        if (path === "/api/firm/clients?view=names") return [client];
        if (path === "/api/firm/service-invoices") return { invoices };
        if (path === "/api/firm/wip") return { clients: [] };
        return { tasks: [] };
      },
    },
  });
});

afterEach(async () => {
  await unmountPage();
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
});

async function openTimeTab() {
  await renderPage(PracticeWorkspace);
  const trigger = [...document.querySelectorAll('[role="tab"]')].find(
    (e) => e.textContent === copy["firm.tabTime"]
  );
  expect(trigger).toBeDefined();
  await act(async () => {
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await flushUntil(() => rowText("draft") !== "");
}

describe("T-369 service invoices in the practice workspace", () => {
  it("lists invoices and hides every action without firm.billing.manage", async () => {
    role = "viewer";
    await openTimeTab();
    expect(rowText("draft")).toContain("SI-draft");
    expect(rowText("draft")).toContain(client.name);
    // The formatter wraps the number in bidi isolates; compare the visible text.
    expect(rowText("draft").replace(/[⁦-⁩]/g, "")).toContain("AED 1,050.00");
    expect(pageText()).toContain(copy["firm.invoiceStatusPaid"]);
    expect(buttonByText(new RegExp(`^${copy["firm.sendInvoice"]}$`))).toBeFalsy();
    expect(buttonByText(new RegExp(`^${copy["firm.markInvoicePaid"]}$`))).toBeFalsy();
    expect(buttonByText(new RegExp(`^${copy["firm.voidInvoice"]}$`))).toBeFalsy();
  });

  it("shows only the legal actions per status for a billing manager", async () => {
    role = "firm_admin";
    permissions = ["firm.billing.manage"];
    await openTimeTab();
    const has = (status: string, label: string) => rowButtons(status).includes(label);
    expect(has("draft", copy["firm.sendInvoice"])).toBe(true);
    expect(has("draft", copy["firm.markInvoicePaid"])).toBe(false);
    expect(has("draft", copy["firm.voidInvoice"])).toBe(true);
    expect(has("sent", copy["firm.sendInvoice"])).toBe(false);
    expect(has("sent", copy["firm.markInvoicePaid"])).toBe(true);
    expect(has("sent", copy["firm.voidInvoice"])).toBe(true);
    // An overdue invoice can still be paid or voided (T-386), but not re-sent.
    expect(has("overdue", copy["firm.sendInvoice"])).toBe(false);
    expect(has("overdue", copy["firm.markInvoicePaid"])).toBe(true);
    expect(has("overdue", copy["firm.voidInvoice"])).toBe(true);
    for (const status of ["paid", "void"]) {
      expect(has(status, copy["firm.sendInvoice"])).toBe(false);
      expect(has(status, copy["firm.markInvoicePaid"])).toBe(false);
      expect(has(status, copy["firm.voidInvoice"])).toBe(false);
    }
  });
});
