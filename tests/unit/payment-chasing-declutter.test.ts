// @vitest-environment jsdom
// T-956: aging bucket tiles belong only on the Overdue tab, and History drops the windowed card.
import { act, createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { getQueryFn } from "../../client/src/lib/queryClient";
import PaymentChasing from "../../client/src/pages/PaymentChasing";
import en from "../../client/src/locales/en/invoices.json";

const toast = vi.hoisted(() => vi.fn());

vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", company: { id: "c1" }, companies: [] }),
}));

const overdueRow = {
  invoice: {
    id: "inv-1",
    number: "INV-001",
    customerName: "Acme Trading",
    currency: "AED",
    total: 100,
    dueDate: "2026-12-01",
    status: "overdue",
    doNotChase: false,
    chaseLevel: 0,
  },
  paidAmount: 0,
  outstanding: 100,
  daysOverdue: 5,
  bucket: "1-7" as const,
  recommendedLevel: 1 as const,
};

const overdueBody = {
  rows: [overdueRow],
  buckets: { "1-7": 1, "8-30": 0, "31-60": 0, "60+": 0 },
  totalsByCurrency: { AED: 100 },
  baseCurrency: "AED",
  totalOutstandingBase: 100,
  unconvertedCount: 0,
};

const queueBody = {
  queue: [],
  config: {
    frequencyDays: 7,
    maxLevel: 4,
    preferredMethod: "email",
    autoChaseEnabled: false,
  },
};

const effectivenessBody = {
  totalChases: 2,
  uniqueInvoices: 2,
  paidAfterChase: 1,
  conversionRate: 0.5,
  avgDaysToPayment: 4,
  paidWithin7: 1,
  paidWithin14: 1,
  paidWithin30: 2,
  byLevel: {},
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("payment chasing declutter", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  const waitFor = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await settle();
    expect(check()).toBe(true);
  };
  const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  const switchTab = async (testId: string) => {
    const trigger = byId(testId);
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })
      );
    });
    await settle();
  };

  beforeAll(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    useI18n.getState().setLocale("en");
  });

  beforeEach(() => {
    toast.mockClear();
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          queryFn: getQueryFn({ on401: "throw" }),
          retry: false,
        },
      },
    });
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes("/api/csrf-token")) return json({ csrfToken: "t" });
      if (u.includes("/api/chasing/overdue/")) return json(overdueBody);
      if (u.includes("/api/chasing/queue/")) return json(queueBody);
      if (u.includes("/api/chasing/effectiveness/")) return json(effectivenessBody);
      if (u.includes("/api/chasing/history/")) return json([]);
      return json([]);
    });
    vi.stubGlobal("fetch", fetchMock);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows bucket tiles only on Overdue and omits the windowed History card", async () => {
    act(() => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(PaymentChasing))
      );
    });
    await waitFor(() => byId("overdue-row-INV-001") !== null);

    // 1. Default Overdue tab shows the age-bucket tiles.
    expect(byId("bucket-1-7")).not.toBeNull();

    // 2. Schedule tab hides the age-bucket tiles.
    await switchTab("tab-reminders-schedule");
    expect(byId("bucket-1-7")).toBeNull();

    // 3. History tab hides the age-bucket tiles and omits the windowed metric card.
    await switchTab("tab-reminders-history");
    await waitFor(() => byId("metric-conversion-rate") !== null);
    expect(byId("bucket-1-7")).toBeNull();
    expect(byId("metric-conversion-rate")).not.toBeNull();
    expect(byId("metric-avg-days")).not.toBeNull();
    expect(byId("metric-windowed")).toBeNull();
    expect(container.textContent).toContain(en["invoices.reminders.metricConversion"]);
    expect(container.textContent).not.toContain("Paid within 7 · 14 · 30 days");
    expect("invoices.reminders.metricWindow" in en).toBe(false);

    // 4. Switching back to Overdue restores the age-bucket tiles.
    await switchTab("tab-reminders-overdue");
    expect(byId("bucket-1-7")).not.toBeNull();
  });
});
