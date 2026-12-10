// @vitest-environment jsdom
/**
 * T-838, T-840, T-841: presentation rules for dashboard cards — budget widget empty/currency/
 * error/loading behaviour, VAT tile ledger sub-line, net margin removal, recent activity removal,
 * clickable recent sales rows, and corporate tax estimate inside CompliancePanel.
 */
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { loadLocale, t as catalogs, useI18n } from "../../client/src/lib/i18n";
import { ApiError } from "../../client/src/lib/queryClient";
import { DashboardOverview } from "../../client/src/pages/dashboard/DashboardOverview";
import { CompliancePanel } from "../../client/src/pages/dashboard/DashboardPlanning";
import { DashboardRecent } from "../../client/src/pages/dashboard/DashboardRecent";
import { BudgetVsActualWidget } from "../../client/src/pages/dashboard/PlanningWidgets";
import type { BudgetVsActualRow } from "../../client/src/pages/dashboard/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });

const net = vi.hoisted(() => ({ respond: (_url: string): unknown => ({ ok: [] }) }));

vi.mock("../../client/src/lib/queryClient", async (orig) => {
  const actual = await orig<typeof import("../../client/src/lib/queryClient")>();
  return {
    ...actual,
    apiRequest: async (_method: string, url: string) => {
      const r = net.respond(url);
      if (r === "fail") throw new actual.ApiError("Server error", 500, {});
      if (r === "hang") return new Promise(() => {});
      return (r as { ok: unknown }).ok;
    },
  };
});

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

let root: Root | null = null;
let node: HTMLDivElement | null = null;
let activeClient: QueryClient | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  activeClient?.clear();
  node?.remove();
  root = null;
  node = null;
  activeClient = null;
  act(() => useI18n.getState().setLocale("en"));
});

const ok = (data: unknown) => ({ ok: data });

async function settle(rounds = 15) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
  }
}

async function mount<P extends object>(
  Component: ComponentType<P>,
  props: P,
  {
    locale = "en",
    responder = () => ok([]),
  }: { locale?: "en" | "ar"; responder?: (path: string) => unknown } = {}
) {
  act(() => useI18n.getState().setLocale(locale));
  net.respond = responder;
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          const r = responder(queryKey.filter(Boolean).join("/"));
          if (r === "fail") throw new ApiError("Server error", 500, {});
          if (r === "hang") return new Promise(() => {});
          return (r as { ok: unknown }).ok;
        },
      },
    },
  });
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
        createElement(Router, { hook }, createElement(Component, props))
      )
    );
  });
  await settle();
  return client;
}

const tid = (id: string) => node!.querySelector(`[data-testid="${id}"]`);

function budgetRow(overrides: Partial<BudgetVsActualRow>): BudgetVsActualRow {
  return {
    budgetId: "b1",
    lineId: "l1",
    accountId: "a1",
    accountName: "Office Rent",
    accountNameAr: "إيجار المكتب",
    accountType: "expense",
    budgeted: 1000,
    actual: 800,
    variance: 200,
    variancePercent: 20,
    favourable: true,
    ...overrides,
  };
}

const emptySeries = { series: [] as number[], delta: undefined };

function dashboardModel(overrides: Record<string, unknown> = {}, locale: "en" | "ar" = "en") {
  return {
    t: catalogs[locale],
    locale,
    selectedCompanyId: "c1",
    companyName: "Synthetic Trading LLC",
    company: { baseCurrency: "AED" },
    periodChoice: { preset: "month" as const },
    setPeriodChoice: vi.fn(),
    stats: {
      asOf: "2026-03-31",
      period: { preset: "month", from: "2026-03-01", to: "2026-03-31", label: "This month" },
      cashPosition: 25000,
      cashRunway: null,
      revenue: 50000,
      expenses: 30000,
      otherIncome: 0,
      netProfit: 20000,
      outstanding: 5000,
      outstandingPayables: 2000,
      dpo: null,
      margin: 40,
      prior: { margin: 35 },
      vat: { source: "ledger", outputVat: 2500, inputVat: 1000, vatAccountBalance: 1500 },
      corporateTax: {
        source: "ledger",
        periodFrom: "2026-01-01",
        periodTo: "2026-12-31",
        revenue: 50000,
        expenses: 30000,
        taxableIncome: 50000,
        estimatedLiability: 4500,
      },
      links: {
        revenue: "/reports",
        expenses: "/reports",
        netProfit: "/reports",
        outstanding: "/invoices",
        overdue: "/invoices?status=overdue",
        payables: "/bills",
        cash: "/bank-accounts",
        vat: "/vat-filing",
        corporateTax: "/corporate-tax",
        journal: "/journal",
      },
    },
    statsLoading: false,
    recentInvoices: [],
    invoicesLoading: false,
    hasJournalEntries: false,
    compliance: {
      auditReadiness: { score: 90, issues: [] },
      vatStatus: { filingStatus: "up_to_date", nextDue: "2026-04-28" },
      corporateTaxStatus: { status: "up_to_date", nextDue: "2027-09-30" },
    },
    sparks: { revenue: emptySeries, expenses: emptySeries, profit: emptySeries },
    profit: 20000,
    ...overrides,
  } as any;
}

describe("T-838 BudgetVsActualWidget", () => {
  const baseProps = { companyId: "c1", asOf: "2026-03-31", locale: "en", currency: "AED" };

  it("renders no widget when there is no approved budget (empty response)", async () => {
    await mount(BudgetVsActualWidget, baseProps, { responder: () => ok([]) });
    expect(tid("dashboard-budget-vs-actual")).toBeNull();
  });

  it("renders no widget when every row has budgeted === 0", async () => {
    const rows = [
      budgetRow({ lineId: "l1", budgeted: 0, actual: 400, variance: -400 }),
      budgetRow({ lineId: "l2", budgeted: 0, actual: 0, variance: 0 }),
    ];
    await mount(BudgetVsActualWidget, baseProps, { responder: () => ok(rows) });
    expect(tid("dashboard-budget-vs-actual")).toBeNull();
  });

  it("keeps zero-budget rows in top 5, shows currency in header, omits it in cells", async () => {
    const rows = [
      budgetRow({ lineId: "z1", accountName: "Z1", budgeted: 0, actual: 9000, variance: -9000 }),
      budgetRow({ lineId: "z2", accountName: "Z2", budgeted: 0, actual: 8000, variance: -8000 }),
      budgetRow({ lineId: "z3", accountName: "Z3", budgeted: 0, actual: 7000, variance: -7000 }),
      budgetRow({ lineId: "z4", accountName: "Z4", budgeted: 0, actual: 6000, variance: -6000 }),
      budgetRow({ lineId: "z5", accountName: "Z5", budgeted: 0, actual: 5000, variance: -5000 }),
      budgetRow({
        lineId: "nz1",
        accountName: "Office Rent",
        budgeted: 1000,
        actual: 850,
        variance: 150,
      }),
    ];
    await mount(BudgetVsActualWidget, baseProps, { responder: () => ok(rows) });

    const card = tid("dashboard-budget-vs-actual");
    expect(card).not.toBeNull();
    const header = card!.firstElementChild!;
    expect(header.textContent).toContain("AED");
    const currencySpan = header.querySelector('span[dir="ltr"]');
    expect(currencySpan?.textContent).toBe("AED");

    const tbody = card!.querySelector("tbody")!;
    expect(tbody.querySelectorAll("tr")).toHaveLength(5);
    expect(tbody.textContent).toContain("Z1");
    expect(tbody.textContent).toContain("Z5");
    expect(tbody.textContent).not.toContain("Office Rent");
    expect(tbody.querySelectorAll(".money-currency")).toHaveLength(0);
    expect(tbody.textContent).not.toContain("AED");
  });

  it("shows both budgeted and unbudgeted rows in the table when a budget exists", async () => {
    const rows = [
      budgetRow({
        lineId: "b-rent",
        accountName: "Rent",
        budgeted: 100,
        actual: 50,
        variance: 50,
      }),
      budgetRow({
        lineId: "u-travel",
        accountName: "Unbudgeted travel",
        budgeted: 0,
        actual: 5000,
        variance: -5000,
        favourable: false,
      }),
    ];
    await mount(BudgetVsActualWidget, baseProps, { responder: () => ok(rows) });

    const card = tid("dashboard-budget-vs-actual");
    expect(card).not.toBeNull();
    const tbody = card!.querySelector("tbody")!;
    expect(tbody.querySelectorAll("tr")).toHaveLength(2);
    expect(tbody.textContent).toContain("Rent");
    expect(tbody.textContent).toContain("Unbudgeted travel");
  });

  it("shows budget-load-error when the request fails", async () => {
    await mount(BudgetVsActualWidget, baseProps, { responder: () => "fail" });
    expect(tid("budget-load-error")).not.toBeNull();
  });

  it("shows a skeleton and not the widget while loading", async () => {
    await mount(BudgetVsActualWidget, baseProps, { responder: () => "hang" });
    expect(tid("dashboard-budget-vs-actual")).toBeNull();
    expect(node!.querySelector(".skeleton-shimmer")).not.toBeNull();
  });
});

describe("T-840 VAT tile and CompliancePanel corporate tax", () => {
  it("shows 'From your books' on tile-vat with no corporate-tax text", async () => {
    await mount(DashboardOverview, { m: dashboardModel() });
    const vatTile = tid("tile-vat");
    expect(vatTile).not.toBeNull();
    expect(vatTile!.textContent).toContain("From your books");
    expect(vatTile!.textContent).not.toMatch(/corporate tax/i);
    expect(tid("tile-corporate-tax")).toBeNull();
  });

  it("shows the corporate tax estimate when estimatedLiability is a number", async () => {
    await mount(CompliancePanel, { m: dashboardModel() });
    const hint = tid("tile-corporate-tax");
    expect(hint).not.toBeNull();
    expect(hint!.textContent).toContain("Corporate tax est.");
    expect(hint!.querySelector(".money")?.textContent).toBe("4,500.00");
  });

  it("shows the needs-AED note in CompliancePanel when estimatedLiability is null", async () => {
    const base = dashboardModel();
    const m = dashboardModel({
      stats: {
        ...base.stats,
        corporateTax: {
          ...base.stats.corporateTax,
          taxableIncome: null,
          estimatedLiability: null,
          estimateUnavailable: { code: "CT_FUNCTIONAL_CURRENCY_NOT_AED", baseCurrency: "USD" },
        },
      },
    });
    await mount(CompliancePanel, { m });
    const hint = tid("tile-corporate-tax");
    expect(hint).not.toBeNull();
    expect(hint!.textContent).toContain("USD");
    expect(hint!.textContent).toContain("need AED figures");
    expect(hint!.querySelector(".money")).toBeNull();
  });

  it("renders nothing in CompliancePanel when compliance is missing", async () => {
    await mount(CompliancePanel, { m: dashboardModel({ compliance: null }) });
    expect(tid("dashboard-filing-pulse")).toBeNull();
    expect(tid("tile-corporate-tax")).toBeNull();
  });
});

describe("T-841 DashboardOverview and DashboardRecent cards", () => {
  it("omits text-net-margin from DashboardOverview", async () => {
    await mount(DashboardOverview, { m: dashboardModel() });
    expect(tid("text-net-margin")).toBeNull();
    expect(node!.textContent).not.toContain("Net margin");
    expect(tid("text-revenue")).not.toBeNull();
    expect(tid("text-expenses")).not.toBeNull();
    expect(tid("text-profit")).not.toBeNull();
  });

  it("T-1052: the receivables hint and the draft alert come from the server summary", async () => {
    const summary = {
      recent: [],
      totalCount: 5000,
      draftCount: 3,
      openCount: 7,
      overdueCount: 2,
      needsYouOverdueCount: 2,
    };
    const base = { invoiceSummary: summary };
    // Draft alert only when nothing is revenue yet.
    await mount(DashboardOverview, { m: dashboardModel(base) });
    expect(tid("card-draft-not-revenue")).toBeNull();
    expect(tid("tile-receivables")!.textContent).toMatch(/7/);
    expect(tid("tile-receivables")!.textContent).toMatch(/2/);
    const noRevenue = dashboardModel(base) as any;
    noRevenue.stats = { ...noRevenue.stats, revenue: 0 };
    await mount(DashboardOverview, { m: noRevenue });
    expect(tid("card-draft-not-revenue")!.textContent).toMatch(/3/);
    // Loading or failed summary: no hint, never "No open invoices".
    const failed = { ...noRevenue, invoiceSummary: undefined, invoicesLoading: false };
    await mount(DashboardOverview, { m: failed });
    expect(tid("tile-receivables")!.textContent).not.toMatch(/no open invoices/i);
    // While the summary loads there is no alert and no count.
    const loading = { ...noRevenue, invoiceSummary: undefined, invoicesLoading: true };
    await mount(DashboardOverview, { m: loading });
    expect(tid("card-draft-not-revenue")).toBeNull();
  });

  it("omits Recent activity and posted badge from DashboardRecent", async () => {
    const m = dashboardModel({
      hasJournalEntries: true,
      recentInvoices: [
        {
          id: "inv-1",
          customerName: "Acme LLC",
          number: "INV-0001",
          date: "2026-03-10",
          total: 1000,
          currency: "AED",
          status: "sent",
          invoiceType: "invoice",
        },
      ],
    });
    await mount(DashboardRecent, { m });
    expect(node!.textContent).not.toMatch(/recent activity/i);
    expect(node!.textContent).not.toMatch(/\bposted\b/i);
  });

  it("renders each recent sales invoice row as a link to /invoices/{id}", async () => {
    const m = dashboardModel({
      recentInvoices: [
        {
          id: "inv-42",
          customerName: "Acme LLC",
          number: "INV-0042",
          date: "2026-03-12",
          total: 1500,
          currency: "AED",
          status: "sent",
          invoiceType: "invoice",
        },
      ],
    });
    await mount(DashboardRecent, { m });
    const row = tid("invoice-inv-42");
    expect(row).not.toBeNull();
    const link = row!.querySelector("a");
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("/invoices/inv-42");
    expect(link!.textContent).toContain("Acme LLC");
  });
});
