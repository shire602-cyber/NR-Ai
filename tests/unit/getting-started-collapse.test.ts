// @vitest-environment jsdom
/**
 * T-844: Getting started collapses to one line once the company has activity, defers the four
 * checklist requests until expanded, removes minute pills, offers dismiss always, persists dismiss per company, and hides the Needs-you e-invoicing chip only while
 * the checklist step is visible and readiness succeeded.
 */
import { act, createElement, Fragment, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { loadLocale, useI18n, useTranslation } from "../../client/src/lib/i18n";
import { ApiError, queryClient as appQueryClient } from "../../client/src/lib/queryClient";
import type { EInvoiceReadiness } from "../../client/src/components/einvoice/einvoice-meta";
import type { DashboardModel } from "../../client/src/pages/dashboard/useCustomerDashboardModel";
import { companyActivity } from "../../client/src/pages/dashboard/emptyCompany";
import {
  gettingStartedDismissKey,
  useGettingStartedState,
} from "../../client/src/pages/dashboard/gettingStartedState";
import { GettingStarted } from "../../client/src/pages/dashboard/GettingStarted";
import { NeedsYouStrip } from "../../client/src/pages/dashboard/NeedsYouStrip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

interface MockEInvoiceQuery {
  data: EInvoiceReadiness | undefined;
  error: unknown;
  isError: boolean;
  isFetching: boolean;
  isLoading: boolean;
  errorUpdatedAt: number;
  dataUpdatedAt: number;
  refetch: ReturnType<typeof vi.fn>;
}

const mockState = vi.hoisted(() => ({
  apiCalls: [] as Array<{ method: string; url: string; body?: unknown }>,
  onboardingProgress: {} as Record<
    string,
    { dismissedGettingStarted?: boolean; firstTask?: string | null }
  >,
  einvoice: {
    data: undefined as EInvoiceReadiness | undefined,
    error: null as unknown,
    isError: false,
    isFetching: false,
    isLoading: false,
    errorUpdatedAt: 0,
    dataUpdatedAt: 0,
    refetch: vi.fn(),
  } as MockEInvoiceQuery,
}));

vi.mock("../../client/src/lib/queryClient", async (orig) => {
  const actual = await orig<typeof import("../../client/src/lib/queryClient")>();
  return {
    ...actual,
    apiRequest: async (method: string, url: string, body?: unknown) => {
      mockState.apiCalls.push({ method, url, body });
      const match = url.match(/\/api\/companies\/([^/]+)\/onboarding\/progress/);
      if (match) {
        const cid = match[1];
        if (method === "PUT") {
          const patch = (body ?? {}) as {
            dismissedGettingStarted?: boolean;
            firstTask?: string | null;
          };
          mockState.onboardingProgress[cid] = {
            ...mockState.onboardingProgress[cid],
            ...patch,
          };
        }
        const saved = mockState.onboardingProgress[cid];
        return {
          companyId: cid,
          step: null,
          firstTask: saved?.firstTask ?? null,
          startingPoint: null,
          industry: null,
          cutoverDate: null,
          dismissedGettingStarted: saved?.dismissedGettingStarted ?? false,
          updatedAt: null,
        };
      }
      return [];
    },
  };
});

vi.mock("../../client/src/hooks/useReadOnlyPlanCta", () => ({ useReadOnlyPlanCta: () => null }));
vi.mock("../../client/src/hooks/useDisabledFeatures", () => ({ useDisabledFeatures: () => [] }));
vi.mock("../../client/src/components/einvoice/use-einvoice", () => ({
  useEInvoiceReadiness: () => mockState.einvoice,
}));

const INCOMPLETE_EINVOICE: EInvoiceReadiness = {
  mandate: {
    scope: "b2b",
    band: "50m_plus",
    goLiveDate: "2027-01-01",
    appointAspBy: "2026-07-31",
    daysToGoLive: 120,
    mandatory: true,
    source: "band",
  },
  transmission: {
    enabled: false,
    provider: null,
    environment: null,
    reason: "no_provider",
  },
  items: [],
  done: 1,
  total: 2,
};

const ZERO_STATS = {
  revenue: 0,
  expenses: 0,
  cashPosition: 0,
  outstanding: 0,
  outstandingPayables: 0,
};

const ACTIVE_STATS = {
  revenue: 12_500,
  expenses: 0,
  cashPosition: 0,
  outstanding: 0,
  outstandingPayables: 0,
};

const CHECKLIST_ENDPOINTS = ["customer-contacts", "bank-transactions", "bills", "receipts"];

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

let root: Root | null = null;
let node: HTMLDivElement | null = null;
let activeClient: QueryClient | null = null;

beforeEach(() => {
  window.localStorage.clear();
  mockState.apiCalls = [];
  mockState.onboardingProgress = {};
  mockState.einvoice = {
    data: undefined,
    error: null,
    isError: false,
    isFetching: false,
    isLoading: false,
    errorUpdatedAt: 0,
    dataUpdatedAt: 0,
    refetch: vi.fn(),
  };
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  activeClient?.clear();
  appQueryClient.clear();
  node?.remove();
  root = null;
  node = null;
  activeClient = null;
  window.localStorage.clear();
  act(() => useI18n.getState().setLocale("en"));
});

const settle = async (rounds = 15) => {
  for (let i = 0; i < rounds; i++) {
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
  }
};

const tid = (id: string) => node!.querySelector(`[data-testid="${id}"]`);

interface ModelOverrides {
  selectedCompanyId?: string | null;
  stats?: typeof ZERO_STATS | undefined;
  statsLoading?: boolean;
  statsError?: Error | null;
  recentInvoices?: unknown[];
  invoicesLoading?: boolean;
  hasJournalEntries?: boolean;
  company?: { trnVatNumber?: string | null; baseCurrency?: string | null } | null;
}

function makeModel(t: Record<string, string>, overrides: ModelOverrides = {}): DashboardModel {
  return {
    t,
    locale: useI18n.getState().locale,
    selectedCompanyId: "c1",
    stats: undefined,
    statsLoading: false,
    statsError: null,
    recentInvoices: [],
    invoicesLoading: false,
    hasJournalEntries: false,
    company: { trnVatNumber: "100123456789003", baseCurrency: "AED" },
    ...overrides,
  } as unknown as DashboardModel;
}

interface MountOptions {
  locale?: "en" | "ar";
  seedCache?: (client: QueryClient) => void | Promise<void>;
  queryResponder?: (path: string) => unknown;
}

async function mountHost(Host: ComponentType, options: MountOptions = {}) {
  const { locale = "en", seedCache, queryResponder } = options;
  act(() => useI18n.getState().setLocale(locale));
  const fetchedPaths: string[] = [];
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const path = queryKey.filter(Boolean).join("/");
          fetchedPaths.push(path);
          if (queryResponder) return queryResponder(path);
          if (path.includes("/team/me")) {
            return { role: "owner", permissions: [], grantableRoles: [], viaFirmAccess: false };
          }
          if (path.includes("/bank-statements/report")) {
            return { summary: { unreconciledCount: 0 } };
          }
          return [];
        },
      },
    },
  });
  if (seedCache) await seedCache(client);
  activeClient = client;
  node = document.createElement("div");
  document.body.appendChild(node);
  root = createRoot(node);
  const { hook } = memoryLocation({ path: "/" });
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Router, { hook }, createElement(Host))
      )
    );
  });
  await settle();
  return { client, fetchedPaths };
}

function checklistPaths(paths: string[]) {
  return paths.filter((p) => CHECKLIST_ENDPOINTS.some((ep) => p.includes(ep)));
}

describe("companyActivity", () => {
  it("returns 'none' when stats are missing, failed without data, all zero, or journal failed", () => {
    expect(companyActivity(makeModel({}, { stats: undefined }))).toBe("none");
    expect(
      companyActivity(makeModel({}, { stats: undefined, statsError: new Error("failed") }))
    ).toBe("none");
    expect(
      companyActivity(
        makeModel({}, { stats: ZERO_STATS, recentInvoices: [], hasJournalEntries: false })
      )
    ).toBe("none");
    expect(
      companyActivity(
        makeModel({}, { stats: ZERO_STATS, recentInvoices: [], hasJournalEntries: undefined }),
        false
      )
    ).toBe("none");
  });

  it("returns 'unknown' while stats, invoices or journal are loading without positive evidence", () => {
    expect(companyActivity(makeModel({}, { stats: undefined, statsLoading: true }))).toBe(
      "unknown"
    );
    expect(companyActivity(makeModel({}, { stats: ZERO_STATS, invoicesLoading: true }))).toBe(
      "unknown"
    );
    expect(
      companyActivity(
        makeModel({}, { stats: ZERO_STATS, recentInvoices: [], hasJournalEntries: undefined }),
        true
      )
    ).toBe("unknown");
  });

  it("returns 'active' on any positive evidence, including cached stats with statsError or statsLoading", () => {
    expect(
      companyActivity(makeModel({}, { stats: ACTIVE_STATS, statsError: new Error("failed") }))
    ).toBe("active");
    expect(companyActivity(makeModel({}, { stats: ACTIVE_STATS, statsLoading: true }))).toBe(
      "active"
    );
    expect(
      companyActivity(makeModel({}, { stats: ZERO_STATS, recentInvoices: [{ id: "inv-1" }] }))
    ).toBe("active");
    expect(companyActivity(makeModel({}, { stats: ZERO_STATS, hasJournalEntries: true }))).toBe(
      "active"
    );
    for (const key of [
      "revenue",
      "expenses",
      "cashPosition",
      "outstanding",
      "outstandingPayables",
    ] as const) {
      expect(companyActivity(makeModel({}, { stats: { ...ZERO_STATS, [key]: 50 } })), key).toBe(
        "active"
      );
    }
  });
});

describe("T-844 Getting started collapse, dismiss and e-invoice chip", () => {
  it("a. no activity: checklist rows visible, no Expand button, and the four checklist requests fire", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ZERO_STATS });
      return createElement(GettingStarted, { m });
    };
    const { fetchedPaths } = await mountHost(Host);

    expect(tid("card-first-invoice-guide")).not.toBeNull();
    expect(tid("button-toggle-getting-started")).toBeNull();
    expect(node!.querySelector("[aria-expanded]")).toBeNull();
    expect(node!.querySelectorAll("ol li").length).toBeGreaterThanOrEqual(5);
    expect(tid("button-first-invoice")).not.toBeNull();
    for (const ep of CHECKLIST_ENDPOINTS) {
      expect(
        fetchedPaths.some((p) => p.includes(ep)),
        ep
      ).toBe(true);
    }
  });

  it("b. activity, collapsed: one line with title, aria-expanded='false', no rows, no checklist requests, no uncomputed progress", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ACTIVE_STATS });
      return createElement(GettingStarted, { m });
    };
    const { fetchedPaths } = await mountHost(Host);

    const card = tid("card-first-invoice-guide");
    expect(card).not.toBeNull();
    expect(card!.querySelector("h2")?.textContent).toBe("Getting started");

    const toggle = tid("button-toggle-getting-started") as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle!.tagName).toBe("BUTTON");
    expect(toggle!.getAttribute("type")).toBe("button");
    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(toggle!.getAttribute("aria-controls")).toBeTruthy();
    expect(toggle!.textContent).toBe("Expand");

    expect(node!.querySelector("ol")).toBeNull();
    expect(tid("button-first-invoice")).toBeNull();
    expect(checklistPaths(fetchedPaths)).toEqual([]);
    expect(card!.textContent).not.toMatch(/\d+\s+of\s+\d+/);
  });

  it("b2. activity, collapsed with all four queries cached: shows computed progress without firing new requests", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ACTIVE_STATS });
      return createElement(GettingStarted, { m });
    };
    const { fetchedPaths } = await mountHost(Host, {
      seedCache: (client) => {
        client.setQueryData(["/api/companies", "c1", "customer-contacts"], [{ id: "k1" }]);
        client.setQueryData(["/api/companies", "c1", "bank-transactions"], []);
        client.setQueryData(["/api/companies", "c1", "bills"], []);
        client.setQueryData(["/api/companies", "c1", "receipts"], []);
      },
    });

    const card = tid("card-first-invoice-guide");
    expect(card).not.toBeNull();
    expect(tid("button-toggle-getting-started")?.getAttribute("aria-expanded")).toBe("false");
    expect(node!.querySelector("ol")).toBeNull();
    expect(checklistPaths(fetchedPaths)).toEqual([]);
    // customer (cached) + vat (trnVatNumber set) = 2 of 5 done
    expect(card!.textContent).toContain("2 of 5 done");
  });

  it("c. expand: aria-expanded='true', same button keeps focus, checklist rows render and requests fire", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ACTIVE_STATS });
      return createElement(GettingStarted, { m });
    };
    const { fetchedPaths } = await mountHost(Host);

    const toggle = tid("button-toggle-getting-started") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(checklistPaths(fetchedPaths)).toEqual([]);

    await act(async () => {
      toggle.focus();
      toggle.click();
    });
    await settle();

    const afterToggle = tid("button-toggle-getting-started") as HTMLButtonElement;
    expect(afterToggle).toBe(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(afterToggle.getAttribute("aria-expanded")).toBe("true");
    expect(afterToggle.textContent).toBe("Collapse");

    const controlsId = afterToggle.getAttribute("aria-controls")!;
    const region = document.getElementById(controlsId);
    expect(region).not.toBeNull();
    expect(region!.querySelectorAll("ol li").length).toBeGreaterThanOrEqual(5);
    for (const ep of CHECKLIST_ENDPOINTS) {
      expect(
        fetchedPaths.some((p) => p.includes(ep)),
        ep
      ).toBe(true);
    }
  });

  it("d. dismiss: hides card, moves focus to h1, writes localStorage per company, calls saveOnboardingProgress, remount stays hidden while another company still shows", async () => {
    const makeHost = (companyId: string): ComponentType =>
      function Host() {
        const { t } = useTranslation();
        const m = makeModel(t as Record<string, string>, {
          selectedCompanyId: companyId,
          stats: ACTIVE_STATS,
        });
        return createElement(
          Fragment,
          null,
          createElement("h1", { tabIndex: -1 }, "Overview"),
          createElement(GettingStarted, { m })
        );
      };

    await mountHost(makeHost("c1"));
    const dismissBtn = tid("button-hide-getting-started") as HTMLButtonElement | null;
    expect(dismissBtn).not.toBeNull();
    expect(dismissBtn!.textContent).toBe("Dismiss");

    const heading = node!.querySelector("h1")!;
    await act(async () => {
      dismissBtn!.click();
    });
    await settle();

    expect(tid("card-first-invoice-guide")).toBeNull();
    expect(document.activeElement).toBe(heading);
    expect(window.localStorage.getItem(gettingStartedDismissKey("c1"))).toBe("1");
    expect(window.localStorage.getItem(gettingStartedDismissKey("c2"))).toBeNull();
    expect(
      mockState.apiCalls.some(
        (call) =>
          call.method === "PUT" &&
          call.url === "/api/companies/c1/onboarding/progress" &&
          (call.body as { dismissedGettingStarted?: boolean })?.dismissedGettingStarted === true
      )
    ).toBe(true);

    // Unmount and remount for c1: stays hidden.
    await act(async () => root!.unmount());
    node!.remove();
    root = null;
    node = null;
    await mountHost(makeHost("c1"));
    expect(tid("card-first-invoice-guide")).toBeNull();

    // Unmount and mount for c2: still visible.
    await act(async () => root!.unmount());
    node!.remove();
    root = null;
    node = null;
    await mountHost(makeHost("c2"));
    expect(tid("card-first-invoice-guide")).not.toBeNull();
  });

  it("e. dismiss is always offered (no TRN, unloaded company, collapsed and expanded), not on the empty-company card", async () => {
    const NoTrnHost: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ACTIVE_STATS,
        company: { trnVatNumber: null, baseCurrency: "AED" },
      });
      return createElement(GettingStarted, { m });
    };
    await mountHost(NoTrnHost);
    expect(tid("button-hide-getting-started")).not.toBeNull();
    await act(async () => {
      (tid("button-toggle-getting-started") as HTMLButtonElement).click();
    });
    await settle();
    expect(tid("button-hide-getting-started")).not.toBeNull();

    await act(async () => root!.unmount());
    node!.remove();
    root = null;
    node = null;
    const UnloadedHost: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ACTIVE_STATS, company: null });
      return createElement(GettingStarted, { m });
    };
    await mountHost(UnloadedHost);
    expect(tid("button-hide-getting-started")).not.toBeNull();

    await act(async () => root!.unmount());
    node!.remove();
    root = null;
    node = null;
    const EmptyHost: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ZERO_STATS });
      return createElement(GettingStarted, { m, alwaysShow: true });
    };
    await mountHost(EmptyHost);
    expect(tid("button-hide-getting-started")).toBeNull();
  });

  it("e2. activity still loading: no checklist requests, no card, e-invoicing chip stays visible", async () => {
    mockState.einvoice = { ...mockState.einvoice, data: INCOMPLETE_EINVOICE };
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: undefined, statsLoading: true });
      const gs = useGettingStartedState(m);
      return createElement(
        Fragment,
        null,
        createElement(NeedsYouStrip, {
          companyId: m.selectedCompanyId,
          overdueInvoices: m.recentInvoices ? 0 : undefined,
          compliance: null,
          hideEinvoiceChip: gs.einvoiceChipHidden,
        }),
        createElement(GettingStarted, { m, state: gs })
      );
    };
    const { fetchedPaths } = await mountHost(Host);
    expect(checklistPaths(fetchedPaths)).toEqual([]);
    expect(tid("card-first-invoice-guide")).toBeNull();
    expect(tid("needs-you-einvoice-readiness")).not.toBeNull();
  });

  it("e3. collapsed with partial data (only invoice and TRN) stays visible as a one-line strip with no requests, no progress text and no minute pills", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ACTIVE_STATS,
        recentInvoices: [{ id: "inv-1" }],
      });
      return createElement(GettingStarted, { m });
    };
    const { fetchedPaths } = await mountHost(Host);
    const card = tid("card-first-invoice-guide");
    expect(card).not.toBeNull();
    expect(tid("button-toggle-getting-started")?.getAttribute("aria-expanded")).toBe("false");
    expect(node!.querySelector("ol")).toBeNull();
    expect(checklistPaths(fetchedPaths)).toEqual([]);
    expect(card!.textContent).not.toMatch(/\d+\s+of\s+\d+/);
    expect(node!.querySelectorAll('[data-testid^="getting-started-minutes-"]').length).toBe(0);
  });

  it("e3b. collapsed with cached contacts, bank lines and an invoice (3 certain done, four queries seeded) hides without requests", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ACTIVE_STATS,
        recentInvoices: [{ id: "inv-1" }],
        company: { trnVatNumber: null, baseCurrency: "AED" },
      });
      return createElement(GettingStarted, { m });
    };
    const { fetchedPaths } = await mountHost(Host, {
      seedCache: (client) => {
        client.setQueryData(["/api/companies", "c1", "customer-contacts"], [{ id: "k1" }]);
        client.setQueryData(["/api/companies", "c1", "bank-transactions"], [{ id: "b1" }]);
        client.setQueryData(["/api/companies", "c1", "bills"], []);
        client.setQueryData(["/api/companies", "c1", "receipts"], []);
      },
    });
    expect(tid("card-first-invoice-guide")).toBeNull();
    expect(checklistPaths(fetchedPaths)).toEqual([]);
  });

  it("e4. mature company with outstanding e-invoicing step keeps the collapsed strip", async () => {
    mockState.einvoice = { ...mockState.einvoice, data: INCOMPLETE_EINVOICE };
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ACTIVE_STATS,
        recentInvoices: [{ id: "inv-1" }],
      });
      return createElement(GettingStarted, { m });
    };
    await mountHost(Host);
    expect(tid("button-toggle-getting-started")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("e5. once the user expands, the card never auto-hides; after collapse it may hide and focus moves to the heading", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ACTIVE_STATS,
        recentInvoices: [{ id: "inv-1" }],
        company: { trnVatNumber: null, baseCurrency: "AED" },
      });
      return createElement(
        Fragment,
        null,
        createElement("h1", { tabIndex: -1 }, "Overview"),
        createElement(GettingStarted, { m })
      );
    };
    // Known data: only invoice is done = 1 (no TRN), so the strip shows collapsed.
    await mountHost(Host, {
      queryResponder: (path) =>
        path.includes("customer-contacts") || path.includes("bank-transactions")
          ? [{ id: "x" }]
          : [],
    });
    const toggle = tid("button-toggle-getting-started") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      toggle.focus();
      toggle.click();
    });
    await settle();
    // Invoice, customer, bank are now done (3 of 5): still open because the user expanded it.
    expect(tid("card-first-invoice-guide")).not.toBeNull();
    expect(tid("button-toggle-getting-started")?.getAttribute("aria-expanded")).toBe("true");
    expect(node!.textContent).toContain("3 of 5 done");

    await act(async () => {
      (tid("button-toggle-getting-started") as HTMLButtonElement).click();
    });
    await settle();
    expect(tid("card-first-invoice-guide")).toBeNull();
    expect(document.activeElement).toBe(node!.querySelector("h1"));
  });

  it("e6. chip stays visible when the card is dismissed", async () => {
    mockState.einvoice = { ...mockState.einvoice, data: INCOMPLETE_EINVOICE };
    window.localStorage.setItem(gettingStartedDismissKey("c1"), "1");
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ACTIVE_STATS });
      const gs = useGettingStartedState(m);
      return createElement(
        Fragment,
        null,
        createElement(NeedsYouStrip, {
          companyId: m.selectedCompanyId,
          overdueInvoices: m.recentInvoices ? 0 : undefined,
          compliance: null,
          hideEinvoiceChip: gs.einvoiceChipHidden,
        }),
        createElement(GettingStarted, { m, state: gs })
      );
    };
    await mountHost(Host);
    expect(tid("card-first-invoice-guide")).toBeNull();
    expect(tid("needs-you-einvoice-readiness")).not.toBeNull();
  });

  it("f. NeedsYouStrip hides EInvoiceAttentionChip only when hideEinvoiceChip is true and readiness did not fail", async () => {
    mockState.einvoice = {
      ...mockState.einvoice,
      data: INCOMPLETE_EINVOICE,
      isError: false,
      error: null,
    };

    const HiddenHost: ComponentType = () =>
      createElement(NeedsYouStrip, {
        companyId: "c1",
        overdueInvoices: 0,
        compliance: null,
        hideEinvoiceChip: true,
      });
    await mountHost(HiddenHost);
    expect(tid("needs-you-einvoice-readiness")).toBeNull();
    expect(tid("needs-you-einvoice-readiness-error")).toBeNull();

    await act(async () => root!.unmount());
    node!.remove();
    root = null;
    node = null;
    const VisibleHost: ComponentType = () =>
      createElement(NeedsYouStrip, {
        companyId: "c1",
        overdueInvoices: 0,
        compliance: null,
        hideEinvoiceChip: false,
      });
    await mountHost(VisibleHost);
    expect(tid("needs-you-einvoice-readiness")).not.toBeNull();

    // Failed readiness always shows the error chip even when hideEinvoiceChip is true.
    await act(async () => root!.unmount());
    node!.remove();
    root = null;
    node = null;
    mockState.einvoice = {
      ...mockState.einvoice,
      data: undefined,
      isError: true,
      error: new ApiError("Readiness failed", 500, {}),
      errorUpdatedAt: Date.now(),
    };
    await mountHost(HiddenHost);
    expect(tid("needs-you-einvoice-readiness-error")).not.toBeNull();
  });

  it("f2. coordinated state: chip shows when collapsed, hides when expanded, and returns on dismiss", async () => {
    mockState.einvoice = {
      ...mockState.einvoice,
      data: INCOMPLETE_EINVOICE,
      isError: false,
      error: null,
    };
    const IntegratedHost: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ACTIVE_STATS });
      const gs = useGettingStartedState(m);
      return createElement(
        Fragment,
        null,
        createElement("h1", { tabIndex: -1 }, "Overview"),
        createElement(NeedsYouStrip, {
          companyId: m.selectedCompanyId,
          overdueInvoices: m.recentInvoices ? 0 : undefined,
          compliance: null,
          hideEinvoiceChip: gs.einvoiceChipHidden,
        }),
        createElement(GettingStarted, { m, state: gs })
      );
    };

    await mountHost(IntegratedHost);
    // Collapsed: chip is visible, checklist step is not.
    expect(tid("button-toggle-getting-started")?.getAttribute("aria-expanded")).toBe("false");
    expect(tid("needs-you-einvoice-readiness")).not.toBeNull();
    expect(tid("getting-started-einvoice")).toBeNull();

    // Expand: checklist step shows and chip yields.
    await act(async () => {
      (tid("button-toggle-getting-started") as HTMLButtonElement).click();
    });
    await settle();
    expect(tid("button-toggle-getting-started")?.getAttribute("aria-expanded")).toBe("true");
    expect(tid("getting-started-einvoice")).not.toBeNull();
    expect(tid("needs-you-einvoice-readiness")).toBeNull();

    // Dismiss: card hides and chip returns.
    await act(async () => {
      (tid("button-hide-getting-started") as HTMLButtonElement).click();
    });
    await settle();
    expect(tid("card-first-invoice-guide")).toBeNull();
    expect(tid("needs-you-einvoice-readiness")).not.toBeNull();
  });

  it("f3. NeedsYouStrip omits all-clear when hideEinvoiceChip hides e-invoicing attention", async () => {
    mockState.einvoice = {
      ...mockState.einvoice,
      data: INCOMPLETE_EINVOICE,
      isError: false,
      error: null,
    };

    const HiddenHost: ComponentType = () =>
      createElement(NeedsYouStrip, {
        companyId: "c1",
        overdueInvoices: 0,
        compliance: null,
        hideEinvoiceChip: true,
      });
    await mountHost(HiddenHost);
    expect(tid("needs-you-clear")).toBeNull();
    expect(tid("needs-you-einvoice-readiness")).toBeNull();
    expect(tid("needs-you-einvoice-readiness-error")).toBeNull();

    // When e-invoicing attention is absent and no other chips exist, all-clear still renders.
    await act(async () => root!.unmount());
    node!.remove();
    root = null;
    node = null;
    mockState.einvoice = {
      ...mockState.einvoice,
      data: { ...INCOMPLETE_EINVOICE, done: 2, total: 2 },
      isError: false,
      error: null,
    };
    await mountHost(HiddenHost);
    expect(tid("needs-you-clear")).not.toBeNull();
    expect(tid("needs-you-einvoice-readiness")).toBeNull();
  });

  it("g. no minute pill test ids render when expanded", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ZERO_STATS,
        company: { trnVatNumber: null },
      });
      return createElement(GettingStarted, { m });
    };
    await mountHost(Host);
    expect(node!.querySelectorAll("ol li").length).toBeGreaterThanOrEqual(5);
    expect(node!.querySelectorAll('[data-testid^="getting-started-minutes-"]').length).toBe(0);
  });

  it("never auto-hides at 3+ done steps while the e-invoicing step is still todo", async () => {
    mockState.einvoice = {
      ...mockState.einvoice,
      data: INCOMPLETE_EINVOICE,
      isError: false,
      error: null,
    };
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ACTIVE_STATS,
        recentInvoices: [{ id: "inv-1" }],
      });
      return createElement(GettingStarted, { m });
    };
    await mountHost(Host, {
      seedCache: (client) => {
        client.setQueryData(["/api/companies", "c1", "customer-contacts"], [{ id: "k1" }]);
        client.setQueryData(["/api/companies", "c1", "bank-transactions"], [{ id: "b1" }]);
        client.setQueryData(["/api/companies", "c1", "bills"], []);
        client.setQueryData(["/api/companies", "c1", "receipts"], []);
      },
    });
    // 4 steps done (invoice, customer, bank, vat), but einvoice is todo -> card stays visible.
    expect(tid("card-first-invoice-guide")).not.toBeNull();
  });

  it("renders Arabic labels for Expand, Collapse and Dismiss", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, { stats: ACTIVE_STATS });
      return createElement(GettingStarted, { m });
    };
    await mountHost(Host, { locale: "ar" });

    const toggle = tid("button-toggle-getting-started") as HTMLButtonElement;
    expect(toggle.textContent).toBe("عرض الخطوات");
    expect(tid("button-hide-getting-started")?.textContent).toBe("تجاهل");

    await act(async () => {
      toggle.click();
    });
    await settle();
    expect(toggle.textContent).toBe("طي الخطوات");
  });

  it("h1. pending journal read with empty stats and no invoices hides the card with no checklist requests", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ZERO_STATS,
        recentInvoices: [],
        hasJournalEntries: undefined,
      });
      return createElement(GettingStarted, { m });
    };
    const { client, fetchedPaths } = await mountHost(Host, {
      seedCache: (c) => {
        void c.prefetchQuery({
          queryKey: ["/api/companies", "c1", "journal", "has-entries"],
          queryFn: () => new Promise(() => {}),
        });
      },
    });
    expect(client.getQueryState(["/api/companies", "c1", "journal", "has-entries"])?.status).toBe(
      "pending"
    );
    expect(
      client.getQueryState(["/api/companies", "c1", "journal", "has-entries"])?.fetchStatus
    ).toBe("fetching");
    expect(tid("card-first-invoice-guide")).toBeNull();
    expect(checklistPaths(fetchedPaths)).toEqual([]);
  });

  it("h2. failed journal read with empty stats and no invoices resolves to none and shows the checklist", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ZERO_STATS,
        recentInvoices: [],
        hasJournalEntries: undefined,
      });
      return createElement(GettingStarted, { m });
    };
    const { client } = await mountHost(Host, {
      seedCache: async (c) => {
        await c.prefetchQuery({
          queryKey: ["/api/companies", "c1", "journal", "has-entries"],
          queryFn: async () => {
            throw new ApiError("Journal failed", 500, {});
          },
          retry: false,
        });
      },
    });
    expect(client.getQueryState(["/api/companies", "c1", "journal", "has-entries"])?.status).toBe(
      "error"
    );
    expect(tid("card-first-invoice-guide")).not.toBeNull();
    expect(tid("button-toggle-getting-started")).toBeNull();
    expect(node!.querySelectorAll("ol li").length).toBeGreaterThanOrEqual(5);
  });

  it("h3. collapsed with one failed list (bills 500) and three certain done steps still auto-hides", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ACTIVE_STATS,
        recentInvoices: [{ id: "inv-1" }],
        company: { trnVatNumber: null, baseCurrency: "AED" },
      });
      return createElement(GettingStarted, { m });
    };
    const { client, fetchedPaths } = await mountHost(Host, {
      seedCache: async (c) => {
        c.setQueryData(["/api/companies", "c1", "customer-contacts"], [{ id: "k1" }]);
        c.setQueryData(["/api/companies", "c1", "bank-transactions"], [{ id: "b1" }]);
        c.setQueryData(["/api/companies", "c1", "receipts"], []);
        await c.prefetchQuery({
          queryKey: ["/api/companies", "c1", "bills"],
          queryFn: async () => {
            throw new ApiError("Bills failed", 500, {});
          },
          retry: false,
        });
      },
    });
    expect(client.getQueryState(["/api/companies", "c1", "bills"])?.status).toBe("error");
    expect(tid("card-first-invoice-guide")).toBeNull();
    expect(checklistPaths(fetchedPaths)).toEqual([]);
  });

  it("h4. invoice with an empty contacts list does not count the customer step as done", async () => {
    const Host: ComponentType = () => {
      const { t } = useTranslation();
      const m = makeModel(t as Record<string, string>, {
        stats: ACTIVE_STATS,
        recentInvoices: [{ id: "inv-1" }],
      });
      return createElement(GettingStarted, { m });
    };
    await mountHost(Host, {
      seedCache: (c) => {
        c.setQueryData(["/api/companies", "c1", "customer-contacts"], []);
      },
    });
    expect(tid("card-first-invoice-guide")).not.toBeNull();
    expect(tid("button-toggle-getting-started")?.getAttribute("aria-expanded")).toBe("false");
    expect(tid("card-first-invoice-guide")!.textContent).not.toMatch(/\d+\s+of\s+\d+/);

    await act(async () => {
      (tid("button-toggle-getting-started") as HTMLButtonElement).click();
    });
    await settle();
    expect(node!.textContent).toContain("2 of 5 done");
    expect(tid("button-first-invoice")?.textContent).toContain("· done");
    expect(tid("getting-started-customer")?.textContent).not.toContain("· done");
  });
});
