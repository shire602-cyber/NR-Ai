// @vitest-environment jsdom
// T-994: Void and Send back ask for confirmation before the transition request fires. Renders the
// real screen because the confirmation lives between the row menu and the transition mutation.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: { fiscalYearStartMonth: 1 },
    companyId: "c1",
    isLoading: false,
  }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ gate: () => ({}), gateApproval: () => ({}) }),
}));
vi.mock("@/components/firm/AskNajmaButton", () => ({ AskNajmaButton: () => null }));
vi.mock("@/pages/corporateTax/CtYearEndPanel", () => ({ CtYearEndPanel: () => null }));

import CorporateTax from "../../client/src/pages/CorporateTax";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const BASE = {
  companyId: "c1",
  taxPeriodStart: "2026-01-01",
  taxPeriodEnd: "2026-12-31",
  totalRevenue: 500000,
  totalExpenses: 0,
  totalDeductions: 0,
  taxableIncome: 500000,
  exemptionThreshold: 375000,
  taxRate: 0.09,
  taxPayable: 11250,
  filedAt: null,
  workpaper: null,
  notes: null,
  createdAt: "2026-11-26T00:00:00.000Z",
};
const RETURNS = [
  { ...BASE, id: "ret-draft", status: "draft" },
  { ...BASE, id: "ret-reviewed", status: "reviewed" },
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

let root: Root;
let container: HTMLElement;
let transitions: { url: string; body: unknown }[];

function stubFetch() {
  transitions = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
      if (url.endsWith("/transition") && method === "POST") {
        transitions.push({ url, body: JSON.parse(String(init?.body)) });
        return Promise.resolve(json({}));
      }
      if (url.endsWith("/corporate-tax/returns") && method === "GET") {
        return Promise.resolve(json(RETURNS));
      }
      if (url.endsWith("/related-parties")) return Promise.resolve(json([]));
      return Promise.resolve(json({}));
    })
  );
}

async function waitForUi(assertion: () => void) {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assertion();
    },
    { timeout: 3000, interval: 20 }
  );
}

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function openMenuAndPick(returnId: string, itemTestId: string) {
  await waitForUi(() => expect(byId(`button-ct-more-${returnId}`)).not.toBeNull());
  await act(async () => {
    byId(`button-ct-more-${returnId}`)!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
  });
  await waitForUi(() => expect(byId(itemTestId)).not.toBeNull());
  await act(async () => byId(itemTestId)!.click());
}

describe.each(["en", "ar"] as const)("corporate tax transition confirmations (%s)", (locale) => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale });
    await loadLocale(locale);
    stubFetch();
    queryClient.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it.each([
    ["Void", "ret-draft", "menu-ct-void-ret-draft", "void", "corporateTax.voidConfirmTitle"],
    [
      "Send back",
      "ret-reviewed",
      "menu-ct-sendback-ret-reviewed",
      "computed",
      "corporateTax.sendBackConfirmTitle",
    ],
  ])("%s asks first, then sends exactly one request", async (_n, id, item, to, titleKey) => {
    await openMenuAndPick(id, item);
    await waitForUi(() => expect(document.querySelector('[role="alertdialog"]')).not.toBeNull());
    const title = translateNow(titleKey);
    expect(title).not.toBe(titleKey);
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain(title);
    expect(transitions).toHaveLength(0);

    await act(async () => byId("button-ct-transition-confirm")!.click());
    await waitForUi(() => expect(transitions).toHaveLength(1));
    expect(transitions[0].url).toContain(`/returns/${id}/transition`);
    expect(transitions[0].body).toEqual({ to });
    await waitForUi(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(transitions).toHaveLength(1);
  });

  it("Cancel sends nothing", async () => {
    await openMenuAndPick("ret-draft", "menu-ct-void-ret-draft");
    await waitForUi(() => expect(byId("button-ct-transition-cancel")).not.toBeNull());
    await act(async () => byId("button-ct-transition-cancel")!.click());
    await waitForUi(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(transitions).toHaveLength(0);
  });
});
