// @vitest-environment jsdom
// T-164: an amendment's draft row shows figures copied from the original return. Until it has been
// recomputed (computedAt null) the row says so. Renders the real screen with a stubbed API.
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
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import CorporateTax from "../../client/src/pages/CorporateTax";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const BASE = {
  id: "ret-1",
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

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

let root: Root;
let container: HTMLElement;

async function renderWith(row: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
      if (url.endsWith("/corporate-tax/returns") && method === "GET")
        return Promise.resolve(json([{ ...BASE, ...row }]));
      if (url.endsWith("/related-parties")) return Promise.resolve(json([]));
      return Promise.resolve(json({}));
    })
  );
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
    );
  });
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(
        container.querySelector('[data-testid="button-ct-view-ret-1"], tbody tr')
      ).not.toBeNull();
    },
    { timeout: 3000, interval: 20 }
  );
}

const hint = () => container.querySelector('[data-testid="text-ct-draft-copied-ret-1"]');

describe.each(["en", "ar"] as const)("corporate tax draft-copy hint (%s)", (locale) => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale });
    await loadLocale(locale);
    queryClient.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("shows for a draft row with no computedAt", async () => {
    await renderWith({ status: "draft", computedAt: null, amendsReturnId: "orig-1" });
    const text = translateNow("corporateTax.draftCopiedHint");
    expect(text).not.toBe("corporateTax.draftCopiedHint");
    await vi.waitFor(() => expect(hint()?.textContent).toBe(text));
    if (locale === "ar") expect(text).toMatch(/[\u0600-\u06FF]/);
  });

  it("hides once computedAt is set", async () => {
    await renderWith({
      status: "draft",
      computedAt: "2026-11-27T00:00:00.000Z",
      amendsReturnId: "orig-1",
    });
    expect(hint()).toBeNull();
  });

  it("hides for an original draft that is not an amendment", async () => {
    await renderWith({ status: "draft", computedAt: null, amendsReturnId: null });
    expect(hint()).toBeNull();
  });

  it("hides for a filed row", async () => {
    await renderWith({ status: "filed", computedAt: null, filedAt: "2027-03-01T00:00:00.000Z" });
    expect(hint()).toBeNull();
  });
});
