// @vitest-environment jsdom
// T-160: when the amend response says the new draft could not be recalculated
// (`recomputePending`), the screen tells the user to recompute it. Renders the real screen because
// the notice lives in the amend mutation's onSuccess.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));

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
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import CorporateTax from "../../client/src/pages/CorporateTax";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const FILED = {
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
  status: "filed",
  filedAt: "2027-03-01T00:00:00.000Z",
  workpaper: null,
  notes: null,
  createdAt: "2026-11-26T00:00:00.000Z",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

let root: Root;
let container: HTMLElement;
let amendResponse: Record<string, unknown>;

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
      if (url.endsWith("/amend") && method === "POST") {
        return Promise.resolve(json(amendResponse, 201));
      }
      if (url.endsWith("/corporate-tax/returns") && method === "GET") {
        return Promise.resolve(json([FILED]));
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

async function amendFiledReturn() {
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
    );
  });
  await waitForUi(() =>
    expect(container.querySelector('[data-testid="button-ct-more-ret-1"]')).not.toBeNull()
  );
  // A filed return keeps Mark paid as the primary action; Amend lives in the row menu.
  await act(async () => {
    container
      .querySelector<HTMLElement>('[data-testid="button-ct-more-ret-1"]')!
      .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
  });
  await waitForUi(() =>
    expect(document.querySelector('[data-testid="button-ct-amend-ret-1"]')).not.toBeNull()
  );
  await act(async () =>
    document.querySelector<HTMLElement>('[data-testid="button-ct-amend-ret-1"]')!.click()
  );
  await waitForUi(() => expect(toast).toHaveBeenCalled());
}

describe.each(["en", "ar"] as const)("corporate tax amend notice (%s)", (locale) => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale });
    await loadLocale(locale);
    toast.mockClear();
    stubFetch();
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

  it("tells the user to recompute the draft when recomputePending is set", async () => {
    amendResponse = {
      original: FILED,
      amendment: { ...FILED, status: "draft" },
      recomputePending: true,
    };
    await amendFiledReturn();
    const notice = translateNow("corporateTax.amendmentRecomputePending");
    expect(notice).not.toBe("corporateTax.amendmentRecomputePending");
    expect(toast).toHaveBeenCalledWith({
      title: translateNow("corporateTax.amendmentCreated"),
      description: notice,
    });
  });

  it("shows no recompute notice for a clean amendment", async () => {
    amendResponse = { original: FILED, amendment: { ...FILED, status: "draft" } };
    await amendFiledReturn();
    expect(toast).toHaveBeenCalledWith({ title: translateNow("corporateTax.amendmentCreated") });
  });
});
