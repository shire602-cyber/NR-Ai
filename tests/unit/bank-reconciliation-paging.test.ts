// @vitest-environment jsdom
/**
 * T-732: the bank page reads one server-filtered page of lines at a time. Pins the requests the
 * page sends (limit/offset, account, reconciled toggle, debounced search), the pager built from
 * X-Total-Count, the header figures taken from the /report aggregate, and that the dashboard
 * strip reads the unreconciled count from /report instead of a line list.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuthHint, setAuthHint } from "../../client/src/lib/authHint";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });

const TOTAL = 120;
const line = (n: number) => ({
  id: `t-${n}`,
  companyId: "c-1",
  bankAccountId: null,
  bankStatementAccountId: "a-1",
  transactionDate: "2026-06-13",
  description: `LINE ${n}`,
  amount: -10,
  balance: null,
  reference: null,
  category: null,
  matchStatus: "unmatched",
  isReconciled: false,
  matchedJournalEntryId: null,
  matchedReceiptId: null,
  matchedInvoiceId: null,
  matchConfidence: null,
  importSource: "csv",
  createdAt: "2026-06-13T00:00:00Z",
});
const allLines = Array.from({ length: TOTAL }, (_, i) => line(i + 1));

const report = {
  summary: {
    totalTransactions: 500,
    reconciledCount: 380,
    unreconciledCount: 120,
    suggestedCount: 7,
    reconciledPct: 76,
  },
  amounts: { netAmount: -4321.5 },
};

let urls: string[];

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView ??= () => {};
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  setAuthHint();
  window.history.pushState({}, "", "/bank-reconciliation");
  urls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      if (/\/api\/companies$/.test(url)) return json([{ id: "c-1", name: "Oasis" }]);
      if (url.includes("/bank-statements/transactions?")) {
        const q = new URL(url, "http://localhost").searchParams;
        const search = q.get("search");
        const rows = search
          ? allLines.filter((l) => l.description.includes(search.toUpperCase()))
          : allLines;
        const offset = Number(q.get("offset"));
        return json(rows.slice(offset, offset + Number(q.get("limit"))), {
          "X-Total-Count": String(rows.length),
        });
      }
      if (url.includes("/bank-statements/report")) return json(report);
      if (url.endsWith("/bank-accounts"))
        return json([
          { id: "a-1", nameEn: "Operating", bankName: "ADCB", currency: "AED", isActive: true },
        ]);
      return json([]);
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  clearAuthHint();
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  const { useI18n } = await import("../../client/src/lib/i18n");
  useI18n.getState().setLocale("en");
});

const flush = async (ticks = 12) => {
  for (let i = 0; i < ticks; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const rows = () => document.querySelectorAll('[data-testid^="row-transaction-"]');
const lineUrls = () => urls.filter((u) => u.includes("/bank-statements/transactions?"));

async function mountPage(locale: "en" | "ar" = "en") {
  const i18n = await import("../../client/src/lib/i18n");
  await act(async () => i18n.useI18n.getState().setLocale(locale));
  const { queryClient } = await import("../../client/src/lib/queryClient");
  queryClient.clear();
  const { ActiveCompanyProvider } =
    await import("../../client/src/components/ActiveCompanyProvider");
  const { default: BankReconciliation } = await import("../../client/src/pages/BankReconciliation");
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ActiveCompanyProvider, null, createElement(BankReconciliation))
      )
    );
  });
  await flush();
  return queryClient;
}

describe("bank reconciliation pages its lines (T-732)", () => {
  it("asks for the first 50 open lines, never the whole list, and builds a pager from the total", async () => {
    await mountPage("en");
    expect(lineUrls()[0]).toContain("limit=50&offset=0&reconciled=false");
    expect(lineUrls().every((u) => u.includes("limit=50"))).toBe(true);
    expect(rows()).toHaveLength(50);
    expect(byTestId("bank-lines-range")!.textContent).toContain("1");
    expect(byTestId("bank-lines-range")!.textContent).toContain("50");
    expect(byTestId("bank-lines-range")!.textContent).toContain(String(TOTAL));
    expect((byTestId("button-bank-prev-page") as HTMLButtonElement).disabled).toBe(true);

    await act(async () => byTestId("button-bank-next-page")!.click());
    await flush();
    expect(lineUrls().some((u) => u.includes("limit=50&offset=50&reconciled=false"))).toBe(true);
    expect(rows()[0]!.textContent).toContain("LINE 51");
    expect((byTestId("button-bank-prev-page") as HTMLButtonElement).disabled).toBe(false);

    await act(async () => byTestId("button-bank-next-page")!.click());
    await flush();
    expect(rows()).toHaveLength(20);
    expect((byTestId("button-bank-next-page") as HTMLButtonElement).disabled).toBe(true);
  }, 180_000);

  it("takes the header counts from the /report aggregate, not from the loaded rows", async () => {
    await mountPage("en");
    expect(urls.some((u) => u.includes("/bank-statements/report?"))).toBe(true);
    const text = document.body.textContent ?? "";
    // 500 lines in the report although only 50 are loaded; 120 open.
    expect(text).toContain("500");
    expect(text).toContain("120");
    expect(text).toContain("380");
  }, 180_000);

  it("sends a typed search to the server after a pause and goes back to the first page", async () => {
    await mountPage("en");
    await act(async () => byTestId("button-bank-next-page")!.click());
    await flush();
    const input = byTestId("input-search") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "line 7");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Nothing is sent while the user is still typing.
    expect(lineUrls().some((u) => u.includes("search="))).toBe(false);
    await act(async () => new Promise((r) => setTimeout(r, 450)));
    await flush();
    const searched = lineUrls().filter((u) => u.includes("search=line+7"));
    expect(searched).toHaveLength(1);
    expect(searched[0]).toContain("offset=0");
    // LINE 7 and LINE 70..79 match: 11 lines, one page.
    expect(rows()).toHaveLength(11);
    expect(byTestId("bank-lines-range")).toBeNull();
  }, 180_000);

  it("shows reconciled lines with the filter off the server request, and the pager in Arabic", async () => {
    await mountPage("ar");
    expect(rows()).toHaveLength(50);
    const toggle = document.getElementById("show-reconciled")!;
    await act(async () => toggle.click());
    await flush();
    const last = lineUrls().at(-1)!;
    expect(last).toContain("limit=50&offset=0");
    expect(last).not.toContain("reconciled=");
    // The range copy is the Arabic catalog sentence (no English words).
    expect(byTestId("bank-lines-range")!.textContent).toMatch(/[؀-ۿ]/);
  }, 180_000);
});

describe("dashboard needs-you strip reads the bank report (T-732)", () => {
  it("counts unreconciled lines from /report and never loads the line list", async () => {
    const { NeedsYouStrip } = await import("../../client/src/pages/dashboard/NeedsYouStrip");
    const { queryClient } = await import("../../client/src/lib/queryClient");
    queryClient.clear();
    const { useI18n } = await import("../../client/src/lib/i18n");
    await act(async () => useI18n.getState().setLocale("en"));
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(NeedsYouStrip as never, {
            companyId: "c-1",
            invoices: [],
            compliance: null,
          })
        )
      );
    });
    await flush();
    expect(urls.some((u) => u.endsWith("/api/companies/c-1/bank-statements/report"))).toBe(true);
    expect(lineUrls()).toEqual([]);
    expect(document.body.textContent).toContain("120");
  }, 180_000);
});
