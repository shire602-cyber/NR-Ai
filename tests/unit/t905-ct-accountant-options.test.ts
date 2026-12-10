// @vitest-environment jsdom
// Deep links: none exist for deferred tax, external returns, or related parties (no #ct- or ?tab= links target them).
import { Fragment, act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));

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
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import CorporateTax, { CtCompliancePanel } from "../../client/src/pages/CorporateTax";
import { CtYearEndPanel } from "../../client/src/pages/corporateTax/CtYearEndPanel";
import { formatMessage, loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { getQueryFn } from "../../client/src/lib/queryClient";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const SAMPLE_EXTERNAL = [
  {
    id: "ext-1",
    taxPeriodStart: "2024-01-01",
    taxPeriodEnd: "2024-12-31",
    totalRevenue: 100000,
    lossCarriedForward: 25000,
    interestCarriedForward: 0,
    filingReference: "EXT-1",
  },
];

const SAMPLE_DEFERRED = [
  {
    id: "dt-1",
    as_of: "2025-12-31",
    closing_asset: "9000",
    closing_liability: "0",
    status: "posted",
    entry_number: "JE-10",
  },
];

const SAMPLE_RELATED = [
  {
    id: "rp-1",
    name: "Parent Holdings LLC",
    relationship: "related_party" as const,
    jurisdiction: "UAE",
    transactionValue: 500000,
  },
];

const DEFAULT_PROFILE = {
  isQfzp: false,
  freeZone: null,
  mneGroupRevenue: null,
  incorporationDate: null,
  tradeLicenceExpiry: null,
  exciseRegistered: false,
  einvoicingRevenueBand: null,
  adviserConfirmedAt: null,
  adviserName: null,
  adviserReviewPending: true,
};

interface FetchHandlers {
  external?: () => Response;
  deferred?: () => Response;
  related?: () => Response;
  profile?: () => Response;
}

let root: Root;
let container: HTMLElement;
let testQueryClient: QueryClient;

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        queryFn: getQueryFn({ on401: "throw" }),
        retry: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

function stubFetch(handlers: FetchHandlers = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
      if (url.endsWith("/corporate-tax/external-returns")) {
        return Promise.resolve(handlers.external ? handlers.external() : json([]));
      }
      if (url.endsWith("/corporate-tax/deferred-tax")) {
        return Promise.resolve(handlers.deferred ? handlers.deferred() : json([]));
      }
      if (url.endsWith("/corporate-tax/related-parties")) {
        return Promise.resolve(handlers.related ? handlers.related() : json([]));
      }
      if (url.endsWith("/corporate-tax/profile")) {
        return Promise.resolve(handlers.profile ? handlers.profile() : json(DEFAULT_PROFILE));
      }
      if (url.endsWith("/einvoicing/settings")) {
        return Promise.resolve(json({ effectiveBand: null, effectiveBandSource: null }));
      }
      if (url.endsWith("/corporate-tax/returns")) {
        return Promise.resolve(json([]));
      }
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

async function renderNode(element: ReactElement) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: testQueryClient }, element));
  });
}

function typeValue(input: HTMLInputElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setValue.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const disclosure = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const trigger = (id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-testid="${id}"] > button`);
const region = (id: string) =>
  disclosure(id)?.querySelector<HTMLElement>('[role="region"]') ?? null;
const badge = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("T-905: corporate tax accountant options disclosures", () => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale: "en" });
    await loadLocale("en");
    toast.mockClear();
    testQueryClient = makeQueryClient();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    testQueryClient.clear();
    vi.unstubAllGlobals();
  });

  it("renders all three sections collapsed with None recorded when lists are empty", async () => {
    stubFetch();
    await renderNode(
      createElement(
        Fragment,
        null,
        createElement(CtCompliancePanel, { companyId: "c1" }),
        createElement(CtYearEndPanel, { companyId: "c1" })
      )
    );

    const noneRecorded = translateNow("corporateTax.optionsNoneRecorded");
    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("false");
      expect(trigger("ct-options-deferred")!.getAttribute("aria-expanded")).toBe("false");
      expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("false");
      expect(region("ct-options-external")!.hasAttribute("hidden")).toBe(true);
      expect(region("ct-options-deferred")!.hasAttribute("hidden")).toBe(true);
      expect(region("ct-options-related")!.hasAttribute("hidden")).toBe(true);
      expect(badge("ct-options-state-external")!.textContent?.trim()).toBe(noneRecorded);
      expect(badge("ct-options-state-deferred")!.textContent?.trim()).toBe(noneRecorded);
      expect(badge("ct-options-state-related")!.textContent?.trim()).toBe(noneRecorded);
    });
  });

  it("opens deferred, external and related parties automatically when rows exist", async () => {
    stubFetch({
      external: () => json(SAMPLE_EXTERNAL),
      deferred: () => json(SAMPLE_DEFERRED),
      related: () => json(SAMPLE_RELATED),
    });
    await renderNode(
      createElement(
        Fragment,
        null,
        createElement(CtCompliancePanel, { companyId: "c1" }),
        createElement(CtYearEndPanel, { companyId: "c1" })
      )
    );

    const oneRecorded = formatMessage(translateNow("corporateTax.optionsRecordedCount"), {
      count: 1,
    });
    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("true");
      expect(trigger("ct-options-deferred")!.getAttribute("aria-expanded")).toBe("true");
      expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("true");
      expect(region("ct-options-external")!.hasAttribute("hidden")).toBe(false);
      expect(region("ct-options-deferred")!.hasAttribute("hidden")).toBe(false);
      expect(region("ct-options-related")!.hasAttribute("hidden")).toBe(false);
      expect(badge("ct-options-state-external")!.textContent?.trim()).toBe(oneRecorded);
      expect(badge("ct-options-state-deferred")!.textContent?.trim()).toBe(oneRecorded);
      expect(badge("ct-options-state-related")!.textContent?.trim()).toBe(oneRecorded);
    });

    // External and deferred affect tax due, so they cannot be collapsed while rows exist.
    await act(async () => {
      trigger("ct-options-external")!.click();
      trigger("ct-options-deferred")!.click();
    });
    expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("true");
    expect(trigger("ct-options-deferred")!.getAttribute("aria-expanded")).toBe("true");

    // Related parties may still be collapsed by the user even when rows exist.
    await act(async () => {
      trigger("ct-options-related")!.click();
    });
    expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("false");
    expect(region("ct-options-related")!.hasAttribute("hidden")).toBe(true);
  });

  it("keeps year-end sections open and shows error and retry on HTTP 500", async () => {
    let fail = true;
    stubFetch({
      external: () => (fail ? json({ error: "Server error" }, 500) : json([])),
      deferred: () => (fail ? json({ error: "Server error" }, 500) : json([])),
    });
    await renderNode(createElement(CtYearEndPanel, { companyId: "c1" }));

    const loadFailed = translateNow("corporateTax.optionsLoadFailed");
    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("true");
      expect(trigger("ct-options-deferred")!.getAttribute("aria-expanded")).toBe("true");
      expect(badge("ct-options-state-external")!.textContent?.trim()).toBe(loadFailed);
      expect(badge("ct-options-state-deferred")!.textContent?.trim()).toBe(loadFailed);
      const alert = container.querySelector<HTMLElement>('[data-testid="ct-yearend-error"]');
      expect(alert).not.toBeNull();
      expect(alert!.closest("[hidden]")).toBeNull();
      expect(alert!.textContent).toContain(translateNow("corporateTaxScreen.yearEndLoadError"));
      const retryBtn = alert!.querySelector("button");
      expect(retryBtn).not.toBeNull();
      expect(retryBtn!.textContent?.trim()).toBe(translateNow("components.errorTryAgain"));
    });

    fail = false;
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="ct-yearend-error"] button'
    )!;
    await act(async () => {
      retryBtn.click();
    });

    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(container.querySelector('[data-testid="ct-yearend-error"]')).toBeNull();
      expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("false");
      expect(trigger("ct-options-deferred")!.getAttribute("aria-expanded")).toBe("false");
    });
  });

  it("keeps related parties open and shows inline alert and retry on HTTP 500", async () => {
    let fail = true;
    stubFetch({
      related: () => (fail ? json({ error: "Server error" }, 500) : json([])),
    });
    await renderNode(createElement(CtCompliancePanel, { companyId: "c1" }));

    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("true");
      expect(region("ct-options-related")!.hasAttribute("hidden")).toBe(false);
      expect(badge("ct-options-state-related")!.textContent?.trim()).toBe(
        translateNow("corporateTax.optionsLoadFailed")
      );
      const alert = region("ct-options-related")!.querySelector<HTMLElement>('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert!.closest("[hidden]")).toBeNull();
      expect(alert!.textContent).toContain(translateNow("corporateTax.relatedPartiesLoadError"));
      const retryBtn = alert!.querySelector("button");
      expect(retryBtn).not.toBeNull();
      expect(retryBtn!.textContent?.trim()).toBe(translateNow("components.errorTryAgain"));
    });

    fail = false;
    const retryBtn =
      region("ct-options-related")!.querySelector<HTMLButtonElement>('[role="alert"] button')!;
    await act(async () => {
      retryBtn.click();
    });

    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(region("ct-options-related")!.querySelector('[role="alert"]')).toBeNull();
      expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("false");
      expect(badge("ct-options-state-related")!.textContent?.trim()).toBe(
        translateNow("corporateTax.optionsNoneRecorded")
      );
    });
  });

  it("preserves typed external loss input across collapse and reopen", async () => {
    stubFetch();
    await renderNode(createElement(CtYearEndPanel, { companyId: "c1" }));

    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("false");
    });

    await act(async () => {
      trigger("ct-options-external")!.click();
    });
    expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("true");

    const lossInput = container.querySelector<HTMLInputElement>("#ct-ext-loss")!;
    expect(lossInput).not.toBeNull();
    await act(async () => {
      typeValue(lossInput, "45000");
    });
    expect(lossInput.value).toBe("45000");

    await act(async () => {
      trigger("ct-options-external")!.click();
    });
    expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("false");
    expect(region("ct-options-external")!.hasAttribute("hidden")).toBe(true);

    await act(async () => {
      trigger("ct-options-external")!.click();
    });
    expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("true");
    expect(region("ct-options-external")!.hasAttribute("hidden")).toBe(false);
    expect(container.querySelector<HTMLInputElement>("#ct-ext-loss")!.value).toBe("45000");
  });

  it("opens empty closed sections when late data arrives on refetch", async () => {
    let hasRows = false;
    stubFetch({
      external: () => json(hasRows ? SAMPLE_EXTERNAL : []),
      deferred: () => json(hasRows ? SAMPLE_DEFERRED : []),
      related: () => json(hasRows ? SAMPLE_RELATED : []),
    });
    await renderNode(
      createElement(
        Fragment,
        null,
        createElement(CtCompliancePanel, { companyId: "c1" }),
        createElement(CtYearEndPanel, { companyId: "c1" })
      )
    );

    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("false");
      expect(trigger("ct-options-deferred")!.getAttribute("aria-expanded")).toBe("false");
      expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("false");
    });

    hasRows = true;
    await act(async () => {
      await testQueryClient.refetchQueries();
    });

    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(trigger("ct-options-external")!.getAttribute("aria-expanded")).toBe("true");
      expect(trigger("ct-options-deferred")!.getAttribute("aria-expanded")).toBe("true");
      expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("true");
    });
  });

  it("keeps related parties closed when collapsed before late rows arrive", async () => {
    let hasRows = false;
    stubFetch({
      related: () => json(hasRows ? SAMPLE_RELATED : []),
    });
    await renderNode(createElement(CtCompliancePanel, { companyId: "c1" }));

    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("false");
    });

    // User opens and then collapses related parties by hand before data arrives.
    await act(async () => {
      trigger("ct-options-related")!.click();
    });
    expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      trigger("ct-options-related")!.click();
    });
    expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("false");

    hasRows = true;
    await act(async () => {
      await testQueryClient.refetchQueries();
    });

    const oneRecorded = formatMessage(translateNow("corporateTax.optionsRecordedCount"), {
      count: 1,
    });
    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      expect(badge("ct-options-state-related")!.textContent?.trim()).toBe(oneRecorded);
    });
    expect(trigger("ct-options-related")!.getAttribute("aria-expanded")).toBe("false");
    expect(region("ct-options-related")!.hasAttribute("hidden")).toBe(true);
  });

  it("renders adviser banners outside disclosures when review is pending", async () => {
    stubFetch({
      profile: () => json({ ...DEFAULT_PROFILE, adviserReviewPending: true }),
    });

    await renderNode(createElement(CtCompliancePanel, { companyId: "c1" }));
    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      const confirmationBanner = container.querySelector<HTMLElement>(
        '[data-testid="ct-adviser-confirmation-form"]'
      );
      expect(confirmationBanner).not.toBeNull();
      expect(confirmationBanner!.closest("[hidden]")).toBeNull();
      expect(confirmationBanner!.closest('[role="region"]')).toBeNull();
      expect(confirmationBanner!.closest('[data-testid^="ct-options-"]')).toBeNull();
    });

    await renderNode(createElement(CorporateTax));
    await waitForUi(() => {
      expect(testQueryClient.isFetching()).toBe(0);
      const pendingBanner = container.querySelector<HTMLElement>(
        '[data-testid="ct-adviser-review-pending"]'
      );
      expect(pendingBanner).not.toBeNull();
      expect(pendingBanner!.closest("[hidden]")).toBeNull();
      expect(pendingBanner!.closest('[role="region"]')).toBeNull();
      expect(pendingBanner!.closest('[data-testid^="ct-options-"]')).toBeNull();
    });
  });
});
