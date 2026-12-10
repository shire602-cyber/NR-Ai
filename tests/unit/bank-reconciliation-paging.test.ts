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
let dataset = allLines;
let cpInWindow = 5;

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
  dataset = allLines;
  cpInWindow = 5;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/api/csrf-token")) return json({ csrfToken: "x" });
      if (/\/api\/companies$/.test(url)) return json([{ id: "c-1", name: "Oasis" }]);
      if (url.includes("/bank-statements/transactions?")) {
        const q = new URL(url, "http://localhost").searchParams;
        if (q.get("bankAccountId") === "a-2") {
          // Open credits of the other account: `cpInWindow` dated 2026-06-10 plus one old line.
          const inWindow = Array.from({ length: cpInWindow }, (_, i) => ({
            ...line(1000 + i),
            bankStatementAccountId: "a-2",
            transactionDate: "2026-06-10",
            amount: 25,
          }));
          const old = {
            ...line(9999),
            bankStatementAccountId: "a-2",
            transactionDate: "2025-01-01",
            description: "OLD LINE",
            amount: 25,
          };
          const from = q.get("from");
          const to = q.get("to");
          const pool = [...inWindow, old].filter(
            (l) => (!from || l.transactionDate >= from) && (!to || l.transactionDate <= to)
          );
          const off = Number(q.get("offset") ?? 0);
          return json(pool.slice(off, off + Number(q.get("limit"))), {
            "X-Total-Count": String(pool.length),
          });
        }
        const search = q.get("search");
        const rows = search
          ? dataset.filter((l) => l.description.includes(search.toUpperCase()))
          : dataset;
        const offset = Number(q.get("offset"));
        return json(rows.slice(offset, offset + Number(q.get("limit"))), {
          "X-Total-Count": String(rows.length),
        });
      }
      if (url.includes("/bank-statements/report")) return json(report);
      if (url.endsWith("/bank-accounts"))
        return json([
          { id: "a-1", nameEn: "Operating", bankName: "ADCB", currency: "AED", isActive: true },
          { id: "a-2", nameEn: "Dollar", bankName: "ADCB", currency: "USD", isActive: true },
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
            overdueInvoices: 0,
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

describe("bank page edge cases (T-732 review)", () => {
  it("steps back a page when the refetch leaves the last page empty", async () => {
    dataset = allLines.slice(0, 60);
    const client = await mountPage("en");
    await act(async () => byTestId("button-bank-next-page")!.click());
    await flush();
    expect(rows()).toHaveLength(10);
    dataset = allLines.slice(0, 50);
    await act(async () => void client.invalidateQueries());
    await flush();
    expect(rows()).toHaveLength(50);
    expect(byTestId("empty-state-bank-transactions")).toBeNull();
    expect(byTestId("bank-lines-range")).toBeNull();
  }, 180_000);

  async function openTransferPicker() {
    await mountPage("en");
    await act(async () => byTestId("button-match-t-1")!.click());
    await flush();
    const { translateNow } = await import("../../client/src/lib/i18n");
    const transfer = Array.from(
      byTestId("bank-line-actions")!.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent?.trim() === translateNow("banking.line.transfer"))!;
    await act(async () => transfer.click());
    const combo = (i: number) =>
      byTestId("bank-line-actions")!.querySelectorAll<HTMLElement>('[role="combobox"]')[i]!;
    const open = async (i: number) => {
      await act(async () => {
        combo(i).focus();
        combo(i).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    };
    const dollar = (await open(0)).find((o) => o.textContent?.includes("Dollar"))!;
    await act(async () => dollar.click());
    await flush();
    const options = async () => {
      const list = await open(1);
      const names = list.map((o) => o.textContent ?? "");
      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        );
      });
      await flush(4);
      return names;
    };
    return { options };
  }

  it("lists only candidates inside the date window, shows the range, and Show all dates reaches the rest", async () => {
    const { options } = await openTransferPicker();
    const cpUrl = urls.find((u) => u.includes("bankAccountId=a-2"))!;
    // The line is dated 2026-06-13: the window is +/- 30 days, and no exact amount is sent.
    expect(cpUrl).toContain("from=2026-05-14");
    expect(cpUrl).toContain("to=2026-07-13");
    expect(cpUrl).not.toContain("absAmount");
    expect(byTestId("counterparts-range")!.textContent).toContain("2026-05-14");
    expect(byTestId("counterparts-range")!.textContent).toContain("2026-07-13");
    expect((await options()).some((n) => n.includes("OLD LINE"))).toBe(false);

    await act(async () => byTestId("counterparts-all-dates")!.click());
    await flush();
    const widened = urls.filter((u) => u.includes("bankAccountId=a-2")).at(-1)!;
    expect(widened).not.toContain("from=");
    expect(byTestId("counterparts-range")).toBeNull();
    expect((await options()).some((n) => n.includes("OLD LINE"))).toBe(true);
  }, 180_000);

  it("reaches candidates beyond the first 100 with Load more (offset paging)", async () => {
    cpInWindow = 130;
    const { options } = await openTransferPicker();
    expect(byTestId("counterparts-truncated")!.textContent).toMatch(/100.*130/);
    expect((await options()).some((n) => n.includes("LINE 1129"))).toBe(false);

    await act(async () => byTestId("counterparts-load-more")!.click());
    await flush();
    expect(urls.some((u) => u.includes("bankAccountId=a-2") && u.includes("offset=100"))).toBe(
      true
    );
    expect(byTestId("counterparts-truncated")).toBeNull();
    expect((await options()).some((n) => n.includes("LINE 1129"))).toBe(true);
  }, 180_000);
});

describe("counterpartWindow", () => {
  it("is +/- 30 days around the line date", async () => {
    const { counterpartWindow } =
      await import("../../client/src/pages/bank-reconciliation/bank-lines-query");
    expect(counterpartWindow("2026-03-05T10:00:00Z")).toEqual({
      from: "2026-02-03",
      to: "2026-04-04",
    });
  });
});
