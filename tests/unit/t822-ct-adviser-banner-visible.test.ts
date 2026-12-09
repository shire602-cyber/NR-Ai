// @vitest-environment jsdom
// T-822 / tax-close-09: the "Adviser review pending" notice stays visible on the default
// "Returns & calculator" tab (inactive tabs are unmounted or hidden), and exactly one notice
// shows once the user opens the Profile tab. Renders the real screen with a stubbed API.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: { fiscalYearStartMonth: 1, baseCurrency: "AED" },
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
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

let root: Root;
let container: HTMLElement;

const visible = (id: string) =>
  [...container.querySelectorAll(`[data-testid="${id}"]`)].filter((el) => !el.closest("[hidden]"));

describe("T-822 adviser review notice across tabs", () => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale: "en" });
    await loadLocale("en");
    queryClient.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
        if (url.endsWith("/corporate-tax/profile"))
          return Promise.resolve(
            json({ adviserReviewPending: true, adviserConfirmedAt: null, adviserName: null })
          );
        if (url.endsWith("/related-parties")) return Promise.resolve(json([]));
        if (url.endsWith("/corporate-tax/returns")) return Promise.resolve(json([]));
        return Promise.resolve(json({}));
      })
    );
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

  it("shows the pending notice on first render of the default tab", async () => {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    await vi.waitFor(() => expect(visible("ct-adviser-review-pending")).toHaveLength(1));
    expect(container.querySelector('[data-testid="ct-adviser-go-profile"]')).not.toBeNull();
  });

  it("shows one confirmation notice (not two) after switching to the Profile tab", async () => {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    await vi.waitFor(() => expect(visible("ct-adviser-review-pending")).toHaveLength(1));
    await act(async () =>
      (container.querySelector('[data-testid="ct-adviser-go-profile"]') as HTMLElement).click()
    );
    expect(visible("ct-adviser-review-pending")).toHaveLength(0);
    expect(visible("ct-adviser-confirmation-form")).toHaveLength(1);
  });
});
