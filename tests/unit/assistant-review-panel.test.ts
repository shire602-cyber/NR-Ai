// @vitest-environment jsdom
/**
 * T-834: Assistant Review filter removes the misleading "All" option, defaults to "Bank",
 * and loads the open Checks count on first mount so both filter buttons display their
 * open-item count badges immediately.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The first test in a cold run imports the whole ReviewPanel module graph (AnomalyDetection
// included), which can exceed vitest's 5s default on Windows; the assertions are unchanged.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", companies: [], isLoading: false }),
}));

vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}) }),
}));

import { loadLocale, t as catalogs, useI18n } from "../../client/src/lib/i18n";

interface SampleQueueItem {
  id: string;
  description: string;
  amount: string;
  transaction_date: string;
  suggested_account_id: string | null;
  suggested_account_name: string | null;
  suggested_account_name_ar?: string | null;
  suggested_account_code: string | null;
  ai_confidence: string;
  ai_reason: string | null;
}

interface SampleAnomaly {
  id: string;
  type: string;
  rule: string;
  severity: "critical" | "warning" | "info";
  description: string;
  amount: number;
  date: string;
}

interface SampleAnomalyResult {
  anomalies: SampleAnomaly[];
  summary: { total: number; critical: number; warning: number; info: number };
  scannedAt: string | null;
}

function makeBankItem(id: string, description: string): SampleQueueItem {
  return {
    id,
    description,
    amount: "450.00",
    transaction_date: "2026-12-01",
    suggested_account_id: "acc-1",
    suggested_account_name: "Utilities",
    suggested_account_name_ar: "المرافق",
    suggested_account_code: "5210",
    ai_confidence: "0.92",
    ai_reason: null,
  };
}

function makeAnomalies(count: number): SampleAnomalyResult {
  const anomalies: SampleAnomaly[] = Array.from({ length: count }, (_, idx) => ({
    id: `anom-${idx + 1}`,
    type: "duplicate",
    rule: "duplicate_amount",
    severity: "warning",
    description: `Possible duplicate payment #${idx + 1}`,
    amount: 1200,
    date: "2026-12-02",
  }));
  return {
    anomalies,
    summary: { total: count, critical: 0, warning: count, info: 0 },
    scannedAt: count > 0 ? "2026-12-02T08:00:00.000Z" : null,
  };
}

let container: HTMLDivElement;
let root: Root;
let activeClient: QueryClient | null = null;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  window.scrollTo = () => undefined;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia =
    window.matchMedia ||
    ((q: string) =>
      ({
        matches: false,
        media: q,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
        onchange: null,
      }) as unknown as MediaQueryList);
});

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  activeClient?.clear();
  activeClient = null;
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  act(() => useI18n.getState().setLocale("en"));
});

const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function renderReviewPanel(options: {
  bankItems?: SampleQueueItem[];
  anomalies?: SampleAnomalyResult;
}) {
  const bankItems = options.bankItems ?? [];
  const anomalies = options.anomalies ?? makeAnomalies(0);
  const requestedUrls: string[] = [];

  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 60_000,
        queryFn: async ({ queryKey }) => {
          const url = queryKey.join("/");
          requestedUrls.push(url);
          if (url === "/api/companies/c1/ai-gl/queue?status=pending_review") {
            return bankItems;
          }
          if (url === "/api/companies/c1/anomalies") {
            return anomalies;
          }
          return [];
        },
      },
    },
  });
  activeClient = qc;

  const { default: ReviewPanel } = await import("../../client/src/pages/assistant/ReviewPanel");
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ReviewPanel)));
  });
  for (let i = 0; i < 20 && qc.isFetching() > 0; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  return { qc, requestedUrls };
}

describe("Assistant ReviewPanel filter and open-item counts (T-834)", () => {
  it("defaults to Bank, omits All, and shows Checks count on first load", async () => {
    const { requestedUrls } = await renderReviewPanel({
      bankItems: [],
      anomalies: makeAnomalies(3),
    });

    expect(requestedUrls).toContain("/api/companies/c1/anomalies");
    expect(byTestId("review-filter-all")).toBeNull();

    const bankBtn = byTestId("review-filter-bank");
    const checksBtn = byTestId("review-filter-checks");
    expect(bankBtn).not.toBeNull();
    expect(checksBtn).not.toBeNull();
    expect(bankBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(checksBtn!.getAttribute("aria-pressed")).toBe("false");

    expect(byTestId("review-filter-bank-count")).toBeNull();
    expect(byTestId("review-filter-checks-count")?.textContent).toBe("3");
    expect(byTestId("assistant-review-checks")).toBeNull();
    expect(byTestId("button-review-scan")).not.toBeNull();
  });

  it("shows open-item count badges on both Bank and Checks buttons", async () => {
    await renderReviewPanel({
      bankItems: [
        makeBankItem("q-1", "DEWA electricity bill"),
        makeBankItem("q-2", "Etisalat fibre"),
      ],
      anomalies: makeAnomalies(4),
    });

    expect(byTestId("review-filter-bank-count")?.textContent).toBe("2");
    expect(byTestId("review-filter-checks-count")?.textContent).toBe("4");
    expect(byTestId("assistant-review-list")).not.toBeNull();
    expect(byTestId("review-item-q-1")).not.toBeNull();
    expect(byTestId("review-item-q-2")).not.toBeNull();
  });

  it("switches to Checks when clicked and renders the anomalies view", async () => {
    await renderReviewPanel({
      bankItems: [],
      anomalies: makeAnomalies(2),
    });

    await act(async () => {
      byTestId("review-filter-checks")!.click();
    });

    expect(byTestId("review-filter-bank")!.getAttribute("aria-pressed")).toBe("false");
    expect(byTestId("review-filter-checks")!.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId("review-filter-checks-count")?.textContent).toBe("2");
    expect(byTestId("button-review-scan")).toBeNull();

    const checksSection = byTestId("assistant-review-checks");
    expect(checksSection).not.toBeNull();
    expect(checksSection!.textContent).toContain("Possible duplicate payment #1");
    expect(checksSection!.textContent).toContain("Possible duplicate payment #2");
  });

  it("renders localized labels and count badges in Arabic", async () => {
    act(() => useI18n.getState().setLocale("ar"));

    await renderReviewPanel({
      bankItems: [makeBankItem("q-1", "DEWA electricity bill")],
      anomalies: makeAnomalies(2),
    });

    expect(byTestId("review-filter-all")).toBeNull();
    expect(byTestId("review-filter-bank")?.textContent).toContain(
      catalogs.ar["assistant.filterBank"]
    );
    expect(byTestId("review-filter-checks")?.textContent).toContain(
      catalogs.ar["assistant.filterChecks"]
    );
    expect(byTestId("review-filter-bank-count")?.textContent).toBe("1");
    expect(byTestId("review-filter-checks-count")?.textContent).toBe("2");
  });
});
