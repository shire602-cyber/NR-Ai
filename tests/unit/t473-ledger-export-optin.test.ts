// @vitest-environment jsdom
/**
 * T-473: the account ledger reads the full entry set (up to the server cap) only when the user
 * exports. A page view or a page change sends limit and offset only; the export action sends
 * `export=1`. With a search filter the footer total says it is the filtered total.
 */
import { act } from "react";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  byTestId,
  click,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { buildLedgerParams } from "../../client/src/pages/account-ledger/request";

vi.mock("../../client/src/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/queryClient")>();
  const harness = formHarnessQueryClientMock();
  actual.queryClient.setDefaultOptions(harness.queryClient.getDefaultOptions());
  return {
    ...harness,
    queryClient: actual.queryClient,
    refreshAfterWrite: actual.refreshAfterWrite,
  };
});
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ACCOUNT_ID = "a0000000-0000-4000-8000-0000000000a1";
const ACCOUNT = {
  id: ACCOUNT_ID,
  companyId: COMPANY_ID,
  code: "4010",
  nameEn: "Sales Revenue",
  nameAr: "إيرادات المبيعات",
  type: "income",
};
const row = (n: number) => ({
  id: `l${n}`,
  date: "2026-03-01T00:00:00.000Z",
  entryNumber: `JE-${n}`,
  description: `Line ${n}`,
  debit: 0,
  credit: 10,
  runningBalance: 10 * n,
  journalEntryId: `e${n}`,
  journalLineId: `l${n}`,
  memo: null,
  memoKey: null,
  memoParams: null,
  lineKey: null,
  lineParams: null,
  source: "manual",
  status: "posted",
});

/** 60 rows; a request answers its offset window, and the full set only for `export=1`. */
function ledgerFor(params: URLSearchParams) {
  const all = Array.from({ length: 60 }, (_, i) => row(i + 1));
  const offset = Number(params.get("offset") ?? 0);
  const limit = Number(params.get("limit") ?? 25);
  return {
    entries: all.slice(offset, offset + limit),
    allEntries: params.get("export") === "1" ? all : [],
    truncated: false,
    account: ACCOUNT,
    openingBalance: 0,
    totalDebit: 0,
    totalCredit: 600,
    closingBalance: 600,
    totalCount: 60,
  };
}

beforeAll(async () => {
  await loadLocale("en");
  Element.prototype.scrollIntoView ??= () => undefined;
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});
beforeEach(() => {
  resetHarness();
  useI18n.setState({ locale: "en" });
});
afterEach(async () => {
  onlineManager.setOnline(true);
  await unmountPage();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

const urlOf = (call: unknown[]) => new URL(String(call[0]), window.location.origin);

async function loadPage() {
  const fetchLedger = vi.fn(async (input: unknown) => {
    const url = new URL(String(input), window.location.origin);
    return Response.json(ledgerFor(url.searchParams));
  });
  vi.stubGlobal("fetch", fetchLedger);
  window.history.replaceState({}, "", `/accounts/${ACCOUNT_ID}/ledger`);
  const { default: AccountLedger } = await import("../../client/src/pages/AccountLedger");
  await renderPage(AccountLedger);
  await flushUntil(() => !!byTestId("row-entry-l1"));
  return fetchLedger;
}

describe("T-473 buildLedgerParams", () => {
  it("a page request never carries export; an export request does", () => {
    const page = buildLedgerParams({ search: "" }, { kind: "page", page: 3, perPage: 25 });
    expect(page.has("export")).toBe(false);
    expect(page.get("limit")).toBe("25");
    expect(page.get("offset")).toBe("50");

    const filters = { dateFrom: new Date(2026, 3, 1), search: "rent" };
    const exp = buildLedgerParams(filters, { kind: "export" });
    expect(exp.get("export")).toBe("1");
    expect(exp.get("dateStart")).toBe("2026-04-01");
    expect(exp.get("search")).toBe("rent");
  });
});

describe("T-473 the account ledger page", { timeout: 60_000 }, () => {
  it("sends no export parameter on load or page change; the CSV export sends it", async () => {
    const fetchLedger = await loadPage();
    await click(byTestId("button-next-page"));
    await flushUntil(() => !!byTestId("row-entry-l26"));
    expect(fetchLedger.mock.calls.length).toBe(2);
    for (const call of fetchLedger.mock.calls) {
      expect(urlOf(call).searchParams.has("export")).toBe(false);
    }
    expect(urlOf(fetchLedger.mock.calls[1]).searchParams.get("offset")).toBe("25");

    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:test" }));
    const trigger = document.querySelector<HTMLElement>('button[aria-haspopup="menu"]');
    await act(async () => {
      trigger!.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })
      );
    });
    await flushUntil(() => !!byTestId("button-export-csv"));
    await act(async () => {
      byTestId("button-export-csv")!.click();
    });
    await flushUntil(() => fetchLedger.mock.calls.length === 3);
    expect(urlOf(fetchLedger.mock.calls[2]).searchParams.get("export")).toBe("1");
  });

  it("labels the footer total as filtered when a search is active", async () => {
    await loadPage();
    expect(document.body.textContent).toContain("of 60");
    expect(document.body.textContent).not.toContain("filtered entries");
    await type(byTestId("input-search-ledger") as HTMLInputElement, "Line");
    await flushUntil(() => document.body.textContent?.includes("filtered entries") === true);
    expect(document.body.textContent).toContain("of 60 filtered entries");
  });
});
