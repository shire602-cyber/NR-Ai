// @vitest-environment jsdom
/**
 * T-219: deleting a cost center asks through the in-app AlertDialog (useConfirm), never the
 * browser's window.confirm. Cancel leaves the row alone, Confirm sends the DELETE; en and ar.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CostCenters from "../../client/src/pages/CostCenters";
import { loadLocale, t, useI18n } from "../../client/src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", isLoading: false }),
}));
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, getRequiredTier: () => "professional" }),
}));

const REGISTER = "/api/companies/c1/cost-centers";
const center = { id: "cc1", companyId: "c1", code: "CC-1", name: "Sales team", isActive: true };
const totals = {
  costCenterCount: 1,
  activeCostCenterCount: 1,
  allocatedLineCount: 0,
  totalIncome: 0,
  totalExpenses: 0,
  netIncome: 0,
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let deletes: string[];
let confirmSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  deletes = [];
  confirmSpy = vi.fn(() => true);
  vi.stubGlobal("confirm", confirmSpy);
  window.confirm = confirmSpy as unknown as typeof window.confirm;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input).split("?")[0];
    if (init?.method === "DELETE") {
      deletes.push(url);
      return json({});
    }
    if (url.endsWith("/profitability")) {
      return json({ periodStart: null, periodEnd: null, costCenters: [], totals });
    }
    if (url.endsWith(REGISTER)) return json([center]);
    return json({});
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
  act(() => useI18n.getState().setLocale("en"));
});

const until = (assertion: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assertion();
  });
const byTestId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function openConfirm(locale: "en" | "ar") {
  await loadLocale(locale);
  act(() => useI18n.getState().setLocale(locale));
  act(() => {
    root.render(createElement(QueryClientProvider, { client }, createElement(CostCenters)));
  });
  await until(() => expect(container.textContent).toContain("Sales team"));
  const trigger = container.querySelector<HTMLElement>("tbody [aria-haspopup='menu']");
  expect(trigger).toBeTruthy();
  act(() => {
    trigger!.focus();
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await until(() => expect(document.body.querySelector("[role='menuitem']")).toBeTruthy());
  const item = document.body.querySelector<HTMLElement>("[role='menuitem'].text-destructive");
  expect(item).toBeTruthy();
  act(() => item!.click());
  await until(() => expect(document.body.querySelector("[role='alertdialog']")).toBeTruthy());
}

describe.each(["en", "ar"] as const)("T-219 cost center delete confirm (%s)", (locale) => {
  it("opens the in-app dialog and Cancel does not delete", async () => {
    await openConfirm(locale);
    const dialog = document.body.querySelector("[role='alertdialog']")!;
    expect(dialog.textContent).toContain(t[locale]["costCenters.confirmDeleteCostCenter"]);
    expect(dialog.textContent).toContain(t[locale]["common.confirmTitle"]);
    act(() => byTestId("button-confirm-cancel")!.click());
    await until(() => expect(document.body.querySelector("[role='alertdialog']")).toBeNull());
    expect(deletes).toEqual([]);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("Confirm sends the delete", async () => {
    await openConfirm(locale);
    act(() => byTestId("button-confirm-accept")!.click());
    await until(() => expect(deletes).toEqual(["/api/cost-centers/cc1"]));
    expect(confirmSpy).not.toHaveBeenCalled();
  });
});
